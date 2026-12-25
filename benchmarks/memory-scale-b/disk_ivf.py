"""Publish a scope-restricted, disk-backed IVF fixture from verified FP16 pages."""
import argparse
import json
import os
import shutil
import sqlite3
import time
from contextlib import ExitStack, closing
from pathlib import Path

import numpy as np

from ann_backend import IvfFlat
from audit_index import require
from build_index import atomic_write_json, chunk_text, file_sha256
from compact_index import validate

SCOPE = ("scale-user", "default")
AS_OF = "2026-12-19T00:00:00.000Z"
DIM = 512
ROW = np.dtype([("id", "<u4"), ("vector", "<f2", (DIM,))])


def build(index, corpus, model, out, nlist=256):
    started = time.monotonic()
    state = json.loads((index / "compact.json").read_text(encoding="utf8"))
    meta = state["identity"]
    require(state["done"] and meta["dimension"] == DIM and meta["dtype"] == "float16"
            and meta["chunk"] == "192/160-v1" and 1 <= nlist <= 256, "Invalid build")
    require(file_sha256(corpus) == meta["source"], "Source mismatch")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        require(file_sha256(model / name) == meta["model"][name], "Model mismatch")
    out.mkdir(parents=True, exist_ok=True)
    require(not any(out.iterdir()), "Use an empty output directory")
    pages = state["pages"]
    require(shutil.disk_usage(out).free > sum(p["chunks"] for p in pages)*ROW.itemsize + 6*2**30,
            "Insufficient disk space")
    # Sample only records belonging to this snapshot, spread across pages.
    rng = np.random.default_rng(20261220)
    sample = []
    with corpus.open("rb") as stream:
        for i, page in enumerate(pages):
            path = index / f"{i:06d}.npz"
            validate(path, page, DIM)
            require(stream.tell() == page["start"], "Noncontiguous page")
            with np.load(path, allow_pickle=False) as data:
                offsets, vectors = data["offsets"], data["vectors"]
            every = max(1, (sum(p["records"] for p in pages) // (nlist * 32)))
            for start, end in zip(offsets[:-1], offsets[1:]):
                line = stream.readline()
                if rng.integers(every) != 0 or len(sample) >= nlist * 48:
                    continue
                row = json.loads(line)
                if (row["owner"], row["agentId"]) == SCOPE:
                    sample.append(vectors[rng.integers(start, end)].copy())
            require(stream.tell() == page["end"], "Page size")
        require(not stream.read(1) and len(sample) >= nlist, "Incomplete input")
    ivf = IvfFlat(nlist=nlist)
    ivf.centroids = ivf._train_centroids(np.asarray(sample, dtype=np.float32))
    np.save(out / "centers.npy", ivf.centroids, allow_pickle=False)
    print(json.dumps({"training": len(sample), "lists": nlist}), flush=True)
    counts = [0] * nlist
    facts = excluded = 0
    with closing(sqlite3.connect(out / "facts.db")) as db, ExitStack() as stack, corpus.open("rb") as stream:
        db.executescript("""
            PRAGMA temp_store=MEMORY;
            CREATE TABLE facts(id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, pos INTEGER NOT NULL);
            CREATE TABLE dependency(parent TEXT, child INTEGER, PRIMARY KEY(parent,child));
        """)
        files = [stack.enter_context((out / f"{i:03d}.ivf").open("xb")) for i in range(nlist)]
        for i, page in enumerate(pages):
            path = index / f"{i:06d}.npz"
            require(file_sha256(path) == page["sha256"], "Page changed")
            with np.load(path, allow_pickle=False) as data:
                offsets, vectors = data["offsets"], data["vectors"]
            ids = np.zeros(len(vectors), dtype=np.uint32)
            entries, edges = [], []
            for start, end in zip(offsets[:-1], offsets[1:]):
                pos = stream.tell()
                row = json.loads(stream.readline())
                require(row["source"] in ("合成语料 v1", "合成语料 v4", "跨作用域诱饵"), "Synthetic only")
                if (row["owner"], row["agentId"]) != SCOPE:
                    excluded += 1
                    continue
                require(row["revision"] == 1 and row["status"] == "active" and not row["suspends"]
                        and row["validFrom"] <= AS_OF and row["knownAt"] <= AS_OF
                        and not row["validUntil"] and len(chunk_text(row["text"])) == end-start,
                        "Unsupported timeline")
                facts += 1
                ids[start:end] = facts
                entries.append((facts, row["factKey"], pos))
                for dep in row["depends"]:
                    require(dep["revision"] == 1, "Unsupported dependency")
                    edges.append((dep["key"], facts))
            with db:
                db.executemany("INSERT INTO facts VALUES (?,?,?)", entries)
                db.executemany("INSERT INTO dependency VALUES (?,?)", edges)
            active = ids > 0
            packed = np.empty(int(active.sum()), dtype=ROW)
            packed["id"], packed["vector"] = ids[active], vectors[active]
            clusters = ivf._assign_rows(packed["vector"].astype(np.float32))
            order = np.argsort(clusters, kind="stable")
            cursor = 0
            for c, size in enumerate(np.bincount(clusters, minlength=nlist)):
                if size:
                    files[c].write(packed[order[cursor:cursor+size]].tobytes())
                    counts[c] += int(size)
                    cursor += int(size)
            if i % 25 == 0:
                print(json.dumps({"page": i, "facts": facts}), flush=True)
        require(not db.execute("""SELECT 1 FROM dependency d LEFT JOIN facts f
                    ON f.key=d.parent WHERE f.id IS NULL LIMIT 1""").fetchone(), "Missing parent")
    require(file_sha256(corpus) == meta["source"], "Input changed")
    result = {"scope": SCOPE, "at": AS_OF, "source": meta["source"], "model": meta["model"],
              "facts": facts, "excluded": excluded, "chunks": sum(counts), "counts": counts,
              "sha256": {f.name: file_sha256(f) for f in out.iterdir()},
              "elapsed": round(time.monotonic()-started, 2)}
    atomic_write_json(out / "published.json", result)
    print(json.dumps({k: result[k] for k in ("facts", "excluded", "chunks", "elapsed")}), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    for arg in ("index", "corpus", "model", "out"):
        p.add_argument("--" + arg, type=Path, required=True)
    build(**vars(p.parse_args()))
