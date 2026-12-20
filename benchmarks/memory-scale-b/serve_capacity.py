"""Populate an isolated, ephemeral BGE cache from an audited synthetic build."""
import argparse
import json
import os
import secrets
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

import numpy as np
import uvicorn

from audit_index import audit, require
from app.vector_index import exchange


def seed(root, corpus, path):
    directory = os.environ["MYMUSE_BGE_DIR"]
    report = audit(root, corpus, Path(directory))
    require(report["corpus"] == "7df955f8d5feed96b77ecaf089c224fcbf93c917424323b23cc3999f5f14dca6",
            "Expected synthetic capacity-100000-s20261220")
    print(report)
    matrix = np.load(root / "vectors.npy", mmap_mode="r", allow_pickle=False)
    with (root / "chunks.jsonl").open(encoding="utf8") as stream:
        batch = {}
        for i, line in enumerate(stream):
            chunk = json.loads(line)
            require(chunk["chunkId"] == i, "Chunk order")
            key = directory, bytes.fromhex(chunk["textSha256"])
            batch[key] = matrix[i]
            if len(batch) == 8192 or i + 1 == len(matrix):
                exchange(path, directory, list(batch), batch, 512, write=True)
                batch.clear()
    with closing(sqlite3.connect(path)) as db:
        require(db.execute("SELECT count(*) FROM embeddings").fetchone()[0] == len(matrix), "Seed incomplete")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("index", type=Path)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("--port", type=int, default=18974)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="capacity-cache-") as tmp:
        os.environ["MYMUSE_VECTOR_KEY"] = secrets.token_hex(32)
        os.environ["MYMUSE_VECTOR_INDEX"] = str(Path(tmp) / "cache.db")
        seed(args.index, args.corpus, os.environ["MYMUSE_VECTOR_INDEX"])
        uvicorn.run("app.main:app", host="127.0.0.1", port=args.port, access_log=False)
