"""Exercise disk IVF over real loopback HTTP. Reports never contain source text."""
import argparse
import json
import math
import secrets
import socket
import tempfile
import threading
import time
import urllib.request
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.error import HTTPError

import numpy as np
import uvicorn

from audit_index import require
from build_index import atomic_write_json, file_sha256
from disk_http import DiskSnapshot, make_app, SCOPE, AS_OF


@contextmanager
def serve(snapshot):
    token = secrets.token_urlsafe(32)
    server = uvicorn.Server(uvicorn.Config(make_app(snapshot, token), log_level="error",
                                          access_log=False))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        deadline = time.monotonic()+10
        while not server.started:
            require(thread.is_alive() and time.monotonic() < deadline, "Startup failed")
            time.sleep(.02)

        def post(route, body, expected=200, auth=True):
            headers = {"Content-Type": "application/json"}
            if auth:
                headers["Authorization"] = "Bearer " + token
            req = urllib.request.Request(url+route, json.dumps(body).encode(), headers)
            try:
                with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=30) as res:
                    require(res.status == expected, "Unexpected success")
                    return json.load(res)
            except HTTPError as error:
                with error:
                    require(error.code == expected, f"HTTP {error.code}, expected {expected}")
        try:
            yield post
        finally:
            server.should_exit = True
            thread.join(10)
            require(not thread.is_alive(), "Shutdown timeout")


def reference(snapshot, questions):
    # Compute exact top ten distinct facts, not ten chunks. Account for ties by id.
    result = []
    for i in range(0, len(questions), 12):
        block = questions[i:i+12]
        q = np.stack([snapshot.encode(text, True) for text in block])
        scores = np.full((snapshot.n+1, len(q)), -np.inf, np.float32)
        for cid in range(len(snapshot.counts)):
            group = snapshot.block(cid)
            for j in range(0, len(group), 4096):
                items = group[j:j+4096]
                np.maximum.at(scores, items["id"], items["vector"].astype(np.float32) @ q.T)
        for row in scores.T:
            threshold = np.partition(row, -10)[-10]
            ids = np.flatnonzero(row >= threshold)
            result.append(set(ids[np.argsort(-row[ids], kind="stable")[:10]].tolist()))
    return result


def run(args):
    start = time.monotonic()
    questions = [json.loads(s) for s in args.queries.read_text(encoding="utf8").splitlines()]
    texts = list(dict.fromkeys(q["query"] for q in questions if
                 (q["owner"], q["agentId"]) == SCOPE and q["validAt"] == q["knownAt"] == AS_OF))
    require(0 < args.limit <= len(texts), "Insufficient unique queries")
    texts = texts[:args.limit]
    with tempfile.TemporaryDirectory(dir=args.output.parent) as work:
        delta = Path(work) / "overlay.db"
        snapshot = DiskSnapshot(args.index, args.corpus, args.model, delta)
        report = {"snapshot": snapshot.identity, "queries": file_sha256(args.queries),
                  "facts": snapshot.n, "limit": len(texts),
                  "setup": round(time.monotonic()-start, 3), "results": {}}
        expected = reference(snapshot, texts)
        print("exact ready", flush=True)
        with serve(snapshot) as post:
            post("/search", {"query": texts[0]}, 403, False)
            post("/search", {"query": texts[0], "owner": "bait-user"}, 422)
            for probes in (16, 32):
                times, overlap = [], 0
                for text, truth in zip(texts, expected, strict=True):
                    t = time.monotonic()
                    res = post("/search", {"query": text, "probes": probes})
                    times.append((time.monotonic()-t)*1000)
                    ids = {r["id"] for r in res["results"]}
                    require(len(ids) == 10 and all(0 < i <= snapshot.n for i in ids), "Invalid top-k")
                    overlap += len(ids & truth)
                times.sort()
                report["results"][probes] = {"recallAt10": overlap/(len(times)*10),
                    "p50": round(times[math.ceil(len(times)*.5)-1], 2),
                    "p95": round(times[math.ceil(len(times)*.95)-1], 2),
                    "max": round(max(times), 2)}
                print(json.dumps(report["results"][probes]), flush=True)
            with closing(snapshot.connect()) as db:
                parent, child = db.execute("""SELECT d.parent,d.child FROM base.dependency d
                    JOIN base.facts f ON f.key=d.parent
                    WHERE NOT EXISTS(SELECT 1 FROM base.dependency p WHERE p.child=f.id) LIMIT 1""").fetchone()
            replacement = "海风天文台临时观星接驳车上车点为紫藤钟楼"
            change = {"key": parent, "replacement": replacement, "expected": 0}
            wrote = post("/change", change)
            require(wrote["affected"] >= 2, "Cascade absent")
            post("/change", change, 409)
            post("/change", {"key": "unknown-scope", "expected": 1}, 404)
            with closing(snapshot.connect()) as db:
                require(db.execute("SELECT vec,rev FROM delta WHERE id=?", (child,)).fetchone() ==
                        (None, 1), "Dependent not blocked")
        with serve(DiskSnapshot(args.index, args.corpus, args.model, delta)) as post:
            hit = post("/search", {"query": replacement})
            require(any(r["key"] == parent and r["change"] == 1 for r in hit["results"]),
                    "Update missing after reopen")
            post("/change", {"key": parent, "expected": 1})
            gone = post("/search", {"query": replacement})
            require(gone["generation"] == 2 and all(r["key"] != parent and r["id"] != child
                    for r in gone["results"]), "Revoked hit")
        report.update({"cascade": wrote["affected"], "reopened": True, "withdrawn": True,
                       "staleRejected": True, "deniedAnonymous": True, "deniedOwnerOverride": True,
                       "elapsed": round(time.monotonic()-start, 2)})
        atomic_write_json(args.output, report)
        print(json.dumps(report), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for arg in ("index", "corpus", "model", "queries", "output"):
        parser.add_argument("--"+arg, required=True, type=Path)
    parser.add_argument("--limit", type=int, default=96)
    run(parser.parse_args())
