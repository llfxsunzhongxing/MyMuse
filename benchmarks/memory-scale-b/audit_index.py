"""Streaming audit of a completed synthetic BGE index. No fact text in reports."""
import argparse
import hashlib
import json
import os
import time
from pathlib import Path

import numpy as np

from build_index import atomic_write_json, chunk_text, file_sha256


def require(value, message):
    if not value:
        raise ValueError(message)


def audit(root, corpus, model=None):
    start = time.perf_counter()
    cp = json.loads((root / "checkpoint.json").read_text(encoding="utf8"))
    meta = json.loads((root / "manifest.json").read_text(encoding="utf8"))
    counts = meta["counts"]
    n = counts["chunks"]
    require(cp["done"] and meta["status"] == "complete" and meta["synthetic"], "Not published")
    require(cp["nextChunk"] == cp["totalChunks"] == counts["vectors"] == n > 0, "Chunk count")
    require(cp["modelFiles"] == meta["model"]["files"] and cp["modelFiles"], "Model mismatch")
    if model:
        for name, digest in cp["modelFiles"].items():
            require(name in {"model_quantized.onnx", "tokenizer.json"}, "Invalid model file")
            require(file_sha256(model / name) == digest, "Changed model")
    require(cp["corpusSha256"] == meta["corpus"]["sha256"] == file_sha256(corpus), "Changed corpus")
    vectors = np.load(root / "vectors.npy", mmap_mode="r", allow_pickle=False)
    require(vectors.shape == (n, cp["dimension"]) and vectors.dtype == np.float32, "Vector shape")
    for offset in range(0, n, 4096):
        norms = np.linalg.norm(vectors[offset:offset + 4096], axis=1)
        require(np.all(np.isfinite(norms) & (np.abs(norms - 1.0) <= .01)), f"Vector page {offset}")
    hashes = np.empty((n, 32), dtype=np.uint8)
    # Compare forward and reverse membership as multisets using commutative digests.
    def edge(row, part, i):
        key = [row[k] for k in ("owner", "agentId", "factKey", "revision")]
        return int.from_bytes(hashlib.sha256(json.dumps(key + [part, i]).encode()).digest(), "big")
    balance = links = chunks = 0
    with (root / "chunks.jsonl").open(encoding="utf8") as fh:
        for i, line in enumerate(fh):
            row = json.loads(line)
            require(i < n and row["chunkId"] == i and row["facts"], f"Chunk {i}")
            digest = hashlib.sha256(row["text"].encode())
            require(row["textSha256"] == digest.hexdigest(), f"Chunk hash {i}")
            hashes[i] = np.frombuffer(digest.digest(), dtype=np.uint8)
            for ref in row["facts"]:
                balance += edge(ref, ref["chunkNo"], i)
                links += 1
            chunks += 1
    require(chunks == n, "Truncated chunk file")
    facts = 0
    with (root / "facts.jsonl").open(encoding="utf8") as fh, corpus.open(encoding="utf8") as src:
        records = (json.loads(line) for line in src if line.strip())
        for line in fh:
            row = json.loads(line)
            original = next(records, None)
            require(original and all(row[k] == original[k] for k in
                    ("owner", "agentId", "factKey", "revision")), f"Source identity {facts}")
            text = original.get("text") or " ".join(v for v in
                [original["factKey"], original["value"], original.get("nextStep")] if v)
            require(row["text"] == text, f"Source text {facts}")
            parts = chunk_text(text)
            require(len(row["chunkIds"]) == len(parts), f"Parts {facts}")
            for part, i in enumerate(row["chunkIds"]):
                require(0 <= i < n and hashes[i].tobytes() == hashlib.sha256(
                    parts[part].encode()).digest(), f"Link {facts}:{part}")
                balance -= edge(row, part, i)
            facts += 1
        if not meta["settings"]["maxRecords"] and not meta["settings"]["maxChunks"]:
            require(next(records, None) is None, "Unindexed input")
    require(facts == counts["factVersions"] == counts["records"] and not balance, "Membership")
    return {"facts": facts, "chunks": n, "links": links, "corpus": cp["corpusSha256"],
            "sha256": {name: file_sha256(root / name) for name in
                       ("vectors.npy", "facts.jsonl", "chunks.jsonl")},
            "elapsedSeconds": round(time.perf_counter() - start, 2)}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--index", required=True, type=Path)
    p.add_argument("--corpus", required=True, type=Path)
    p.add_argument("--output", type=Path)
    p.add_argument("--model", type=Path, default=os.getenv("MYMUSE_BGE_DIR"))
    args = p.parse_args()
    report = audit(args.index, args.corpus, args.model)
    if args.output:
        atomic_write_json(args.output, report)
    print(json.dumps(report))
