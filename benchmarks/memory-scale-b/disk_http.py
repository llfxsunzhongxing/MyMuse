"""Loopback test fixture. Never attach this synthetic snapshot to a daily store."""
import hashlib
import json
import secrets
import sqlite3
import threading
from contextlib import closing

import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field

from app import rank
from audit_index import require
from build_index import file_sha256
from disk_ivf import DIM, ROW, SCOPE, AS_OF


class Read(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=1, max_length=192)
    probes: int = Field(default=16, ge=1, le=256)


class Edit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(min_length=1, max_length=100)
    expected: int = Field(ge=0)
    replacement: str | None = Field(default=None, min_length=1, max_length=192)


class DiskSnapshot:
    def __init__(self, folder, corpus, model, delta):
        self.folder, self.model, self.delta = folder, str(model), delta
        self.lock = threading.Lock()
        manifest = folder / "published.json"
        m = json.loads(manifest.read_text(encoding="utf8"))
        self.identity = file_sha256(manifest)
        require(tuple(m["scope"]) == SCOPE and m["at"] == AS_OF, "Scope mismatch")
        require(file_sha256(corpus) == m["source"], "Changed source")
        for name in ("model_quantized.onnx", "tokenizer.json"):
            require(file_sha256(model / name) == m["model"][name], "Changed model")
        self.counts = m["counts"]
        self.n = m["facts"]
        self.hashes = m["sha256"]
        require(0 < len(self.counts) <= 256 and sum(self.counts) == m["chunks"], "Invalid list count")
        for name in ("facts.db", "centers.npy"):
            require(file_sha256(folder / name) == self.hashes[name], "Damaged metadata")
        self.centers = np.load(folder / "centers.npy", allow_pickle=False)
        require(self.centers.shape == (len(self.counts), DIM) and np.isfinite(self.centers).all(),
                "Bad centroids")
        fresh = not delta.exists()
        with closing(sqlite3.connect(delta)) as db, db:
            if not fresh:
                require(db.execute("SELECT identity FROM generation WHERE id=1").fetchone() ==
                        (self.identity,), "Wrong overlay")
                db.execute("SELECT id,vec,rev FROM delta LIMIT 0")
            db.executescript("""
            CREATE TABLE IF NOT EXISTS generation(id INTEGER PRIMARY KEY, identity TEXT, rev INTEGER);
            CREATE TABLE IF NOT EXISTS delta(id INTEGER PRIMARY KEY, vec BLOB, rev INTEGER NOT NULL);
            """)
            db.execute("INSERT OR IGNORE INTO generation VALUES (1,?,0)", (self.identity,))
            require(db.execute("SELECT identity FROM generation WHERE id=1").fetchone()[0] ==
                    self.identity, "Wrong overlay")
        self.uri = (folder / "facts.db").resolve().as_uri() + "?mode=ro&immutable=1"

    def connect(self):
        db = sqlite3.connect(self.delta.resolve().as_uri() + "?mode=rw", uri=True)
        try:
            db.execute("ATTACH DATABASE ? AS base", (self.uri,))
        except Exception:
            db.close()
            raise

        return db

    def generation(self, db):
        row = db.execute("SELECT identity,rev FROM generation WHERE id=1").fetchone()
        require(row and row[0] == self.identity and type(row[1]) is int and row[1] >= 0,
                "Invalid generation")
        return row[1]

    def encode(self, text, query):
        prefix = "为这个句子生成表示以用于检索相关文章：" if query else ""
        return rank.encode(self.model, [prefix + text])[0].astype("<f4")

    def block(self, i):
        name = f"{i:03d}.ivf"
        data = (self.folder / name).read_bytes()
        require(len(data) == self.counts[i]*ROW.itemsize and
                hashlib.sha256(data).hexdigest() == self.hashes[name], "Damaged vector list")
        return np.frombuffer(data, dtype=ROW)

    def change(self, edit):
        with self.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            rev = self.generation(db)
            if rev != edit.expected:
                raise HTTPException(409, "Stale generation")
            row = db.execute("SELECT id FROM base.facts WHERE key=?", (edit.key,)).fetchone()
            if row is None:
                raise HTTPException(404, "Unknown fact")
            if edit.replacement and db.execute(
                    "SELECT 1 FROM base.dependency WHERE child=?", row).fetchone():
                raise HTTPException(409, "Dependent facts require confirmed prerequisites")
            changed = db.execute("""WITH RECURSIVE affected(id) AS (
                SELECT ? UNION SELECT d.child FROM affected a JOIN base.facts f ON f.id=a.id
                JOIN base.dependency d ON d.parent=f.key)
                SELECT id FROM affected LIMIT 4097""", row).fetchall()
            if len(changed) > 4096:
                raise HTTPException(409, "Rebuild required")
            db.executemany("INSERT OR REPLACE INTO delta VALUES (?,NULL,?)",
                           [(item[0], rev+1) for item in changed])
            if db.execute("SELECT count(*) FROM delta").fetchone()[0] > 4096:
                raise HTTPException(409, "Overlay full")
            if edit.replacement:
                vec = self.encode(edit.replacement, False)
                db.execute("UPDATE delta SET vec=? WHERE id=?", (vec.tobytes(), row[0]))
            db.execute("UPDATE generation SET rev=rev+1")
            return {"generation": rev+1, "affected": len(changed)}

    def search(self, query):
        with self.lock, closing(self.connect()) as db:
            db.execute("BEGIN")
            rev = self.generation(db)
            encoded = self.encode(query.query, True)
            clusters = np.argsort(-(self.centers @ encoded), kind="stable")[:query.probes]
            scores = np.full(self.n+1, -np.inf, dtype=np.float32)
            for cluster in clusters:
                data = self.block(cluster)
                for j in range(0, len(data), 4096):
                    group = data[j:j+4096]
                    values = group["vector"].astype(np.float32) @ encoded
                    np.maximum.at(scores, group["id"], values)
            changes = {}
            for idx, value, version in db.execute("SELECT id,vec,rev FROM delta"):
                require(1 <= idx <= self.n and 1 <= version <= rev and
                        (value is None or (isinstance(value, bytes) and len(value) == DIM*4
                         and np.isfinite(np.frombuffer(value, dtype="<f4")).all())), "Bad overlay row")
                scores[idx] = (-np.inf if value is None else
                               float(np.frombuffer(value, dtype="<f4") @ encoded))
                changes[idx] = version
            cutoff = np.partition(scores, -10)[-10] if len(scores) >= 10 else -np.inf
            ids = np.flatnonzero((scores >= cutoff) & np.isfinite(scores))
            ids = ids[np.argsort(-scores[ids], kind="stable")[:10]]
            result = []
            for i in ids.tolist():
                key = db.execute("SELECT key FROM base.facts WHERE id=?", (i,)).fetchone()[0]
                result.append({"id": i, "key": key, "change": changes.get(i, 0)})
            return {"generation": rev, "results": result}


def make_app(snapshot, token):
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)

    @app.middleware("http")
    async def authorize(request: Request, call_next):
        if not secrets.compare_digest(request.headers.get("authorization", "").encode(),
                                      ("Bearer " + token).encode()):
            return Response(status_code=403)
        return await call_next(request)

    @app.post("/search")
    def search(query: Read):
        try:
            return snapshot.search(query)
        except (ValueError, OSError, sqlite3.Error):
            raise HTTPException(503, "Snapshot unavailable") from None

    @app.post("/change")
    def change(edit: Edit):
        try:
            return snapshot.change(edit)
        except (ValueError, OSError, sqlite3.Error):
            raise HTTPException(503, "Snapshot unavailable") from None

    return app
