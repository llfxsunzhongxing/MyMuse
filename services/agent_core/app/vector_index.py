"""Optional disk-backed exact index. Only probe keys from the authorized snapshot."""
import hashlib
import logging
import sqlite3
from contextlib import closing
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=2)
def fingerprint(directory):
    digest = hashlib.sha256(b"bge-cls-normalized-256-v1")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        digest.update(hashlib.sha256((Path(directory) / name).read_bytes()).digest())
    return digest.digest()


def exchange(path, directory, keys, vectors, dimension, write=False):
    import numpy as np

    try:
        model = fingerprint(directory)
        with closing(sqlite3.connect(path, timeout=0.3)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS embeddings(
                model BLOB, digest BLOB, data BLOB NOT NULL, checksum BLOB NOT NULL,
                PRIMARY KEY(model,digest))""")
            if write:
                def records():
                    for key in keys:
                        data = vectors[key].astype("<f4").tobytes()
                        yield model, key[1], data, hashlib.sha256(model + key[1] + data).digest()

                db.executemany("INSERT OR REPLACE INTO embeddings VALUES(?,?,?,?)", records())
                db.execute("""DELETE FROM embeddings WHERE rowid <=
                    (SELECT rowid FROM embeddings ORDER BY rowid DESC LIMIT 1 OFFSET 65536)""")
                return
            by_hash = {key[1]: key for key in keys}
            hashes = list(by_hash)
            for start in range(0, len(hashes), 400):
                batch = hashes[start:start + 400]
                marks = ",".join("?" for _ in batch)
                rows = db.execute(
                    "SELECT digest,data,checksum FROM embeddings WHERE model=? "
                    f"AND digest IN ({marks})", [model, *batch])
                for digest, data, checksum in rows:
                    if not isinstance(data, bytes) or len(data) != dimension * 4:
                        continue
                    if hashlib.sha256(model + digest + data).digest() != checksum:
                        continue
                    vector = np.frombuffer(data, dtype="<f4")
                    if np.isfinite(vector).all():
                        vectors[by_hash[digest]] = vector
    except (sqlite3.Error, OSError):
        logging.getLogger(__name__).warning("Vector index unavailable, using memory only")
