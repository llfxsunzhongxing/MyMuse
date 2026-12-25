"""Optional disk-backed exact index. Only probe keys from the authorized snapshot."""
import hashlib
import hmac
import logging
import os
import sqlite3
from contextlib import closing, contextmanager
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=2)
def fingerprint(directory):
    digest = hashlib.sha256(b"bge-cls-normalized-256-v1")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        digest.update(hashlib.sha256((Path(directory) / name).read_bytes()).digest())
    return digest.digest()


@contextmanager
def index_lifetime():
    """Keep SQLite's WAL open between page batches in the opt-in disk cache."""
    path = os.getenv("MYMUSE_VECTOR_INDEX")
    db = None
    if path and os.getenv("MYMUSE_VECTOR_KEY") and os.getenv("MYMUSE_PERSIST_PAGES") == "true":
        try:
            db = sqlite3.connect(path, timeout=1)
            db.execute("PRAGMA journal_mode=WAL").fetchone()
            # Open the shared WAL handle without holding a read transaction.
            db.execute("SELECT count(*) FROM sqlite_master").fetchone()
        except sqlite3.Error:
            logging.getLogger(__name__).warning("Restart cache unavailable at startup")
    try:
        yield
    finally:
        if db is not None:
            db.close()


def configure_cache(db):
    db.execute("PRAGMA secure_delete=ON")
    if os.getenv("MYMUSE_PERSIST_PAGES") == "true" and db.execute(
            "PRAGMA journal_mode").fetchone()[0] == "wal":
        # This stores reconstructible cache entries, never the authoritative
        # events. A power loss may require replaying the last checkpoint.
        db.execute("PRAGMA synchronous=NORMAL")
        # Let a normal 100k publication finish before a checkpoint competes
        # with the foreground writer. Bound the WAL again on the next reset.
        size = db.execute("PRAGMA page_size").fetchone()[0]
        db.execute(f"PRAGMA wal_autocheckpoint={(384 << 20) // size}")
        db.execute("PRAGMA journal_size_limit=67108864")


def _trim(db, limit=250000):
    # A reverse OFFSET across every vector can take longer than inference.
    # Probe the ends of the rowid tree first. REPLACE can leave gaps, so
    # count live rows before removing exactly the surplus from the old end.
    low, high = db.execute(
        "SELECT (SELECT min(rowid) FROM embeddings), (SELECT max(rowid) FROM embeddings)"
    ).fetchone()
    if low is None or high - low < limit:
        return
    excess = db.execute("SELECT count(*) FROM embeddings").fetchone()[0] - limit
    if excess > 0:
        db.execute("""DELETE FROM embeddings WHERE rowid <=
            (SELECT rowid FROM embeddings ORDER BY rowid LIMIT 1 OFFSET ?)""", (excess - 1,))


def exchange(path, directory, keys, vectors, dimension, write=False):
    import numpy as np

    secret = os.getenv("MYMUSE_VECTOR_KEY", "")
    if not secret:
        return
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.exceptions import InvalidTag

        raw = bytes.fromhex(secret)
        if len(raw) != 32:
            raise ValueError("Expected 32-byte key")
        cipher = AESGCM(hmac.digest(raw, b"mymuse/vector/aes", "sha256"))

        def token(key):
            return hmac.digest(raw, b"mymuse/vector/id" + key[1], "sha256")

        model = fingerprint(directory)
        with closing(sqlite3.connect(path, timeout=0.3)) as db, db:
            configure_cache(db)
            db.execute("""CREATE TABLE IF NOT EXISTS embeddings(
                model BLOB, digest BLOB, data BLOB NOT NULL, checksum BLOB NOT NULL,
                PRIMARY KEY(model,digest))""")
            if write:
                def records():
                    for key in keys:
                        data = vectors[key].astype("<f4").tobytes()
                        digest = token(key)
                        nonce = os.urandom(12)
                        yield model, digest, cipher.encrypt(nonce, data, model + digest), nonce

                db.executemany("INSERT OR REPLACE INTO embeddings VALUES(?,?,?,?)", records())
                _trim(db)
                return
            # Bound the read mapping to encrypted SQLite pages. No decrypted
            # vectors or connection state are carried across transactions.
            db.execute("PRAGMA mmap_size=1073741824")
            by_hash = {token(key): key for key in keys}
            hashes = list(by_hash)
            for start in range(0, len(hashes), 400):
                batch = hashes[start:start + 400]
                marks = ",".join("?" for _ in batch)
                rows = db.execute(
                    "SELECT digest,data,checksum FROM embeddings WHERE model=? "
                    f"AND digest IN ({marks})", [model, *batch])
                for digest, data, checksum in rows:
                    if not isinstance(data, bytes) or len(data) != dimension * 4 + 16:
                        continue
                    if not isinstance(checksum, bytes) or len(checksum) != 12:
                        continue
                    try:
                        data = cipher.decrypt(checksum, data, model + digest)
                    except InvalidTag:
                        continue
                    vector = np.frombuffer(data, dtype="<f4")
                    if np.isfinite(vector).all():
                        vectors[by_hash[digest]] = vector
    except (sqlite3.Error, OSError, ValueError, ImportError):
        logging.getLogger(__name__).warning("Vector index unavailable, using memory only")
