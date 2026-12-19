"""Export real 10k corpus vectors and encoded queries for the pgvector bench.

Reads the BGE index produced by build_index.py, maps every chunk to its owner
and agent scope, encodes a balanced sample of real corpus queries with the same
BGE query prefix used by the sidecar, and writes plain .npy/.jsonl files that
benchmarks/memory-scale-b/pgvector_bench.ts can load without a Python runtime.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/agent_core"))


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--index-dir", required=True)
    parser.add_argument("--query-file", required=True)
    parser.add_argument("--model-dir", default=os.getenv("MYMUSE_BGE_DIR", ""))
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-queries", type=int, default=200)
    return parser.parse_args()


def read_jsonl(path: Path):
    rows = []
    with path.open("r", encoding="utf8") as handle:
        for line in handle:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def main():
    args = parse_args()
    started = time.perf_counter()
    if not args.model_dir:
        raise SystemExit("Set --model-dir or MYMUSE_BGE_DIR")
    index_dir = Path(args.index_dir)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    vectors = np.load(index_dir / "vectors.npy").astype(np.float32)
    chunks = read_jsonl(index_dir / "chunks.jsonl")
    if len(chunks) != len(vectors):
        raise SystemExit(f"chunk/vector mismatch: {len(chunks)} vs {len(vectors)}")
    fact_chunks = defaultdict(list)
    meta_rows = []
    for chunk in chunks:
        fact = chunk["facts"][0]
        chunk_id = int(chunk["chunkId"])
        fact_chunks[(fact["factKey"], int(fact["revision"]))].append(chunk_id)
        meta_rows.append(
            {
                "id": chunk_id,
                "owner": fact["owner"],
                "agentId": fact["agentId"],
                "bucket": chunk_id % 1000,
                "active": True,
            }
        )
    with (out_dir / "chunks-meta.jsonl").open("w", encoding="utf8") as handle:
        for row in meta_rows:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    queries = read_jsonl(Path(args.query_file))
    by_category = defaultdict(list)
    for query in queries:
        if query.get("answerable"):
            by_category[query["category"]].append(query)
    selected = []
    categories = sorted(by_category)
    index = 0
    while len(selected) < args.max_queries:
        added = False
        for category in categories:
            items = by_category[category]
            if index < len(items) and len(selected) < args.max_queries:
                selected.append(items[index])
                added = True
        if not added:
            break
        index += 1

    from app import rank

    query_vectors = []
    for start in range(0, len(selected), 16):
        block = selected[start : start + 16]
        query_vectors.append(
            rank.encode(
                args.model_dir,
                ["为这个句子生成表示以用于检索相关文章：" + item["query"] for item in block],
            ).astype(np.float32)
        )
    query_matrix = np.concatenate(query_vectors, axis=0) if query_vectors else np.zeros((0, vectors.shape[1]), dtype=np.float32)
    np.save(out_dir / "query-vectors.npy", query_matrix)

    query_rows = []
    for query in selected:
        expected = []
        for version in query.get("allowedVersions", []):
            expected.extend(fact_chunks.get((version["key"], int(version["revision"])), []))
        query_rows.append(
            {
                "id": query["id"],
                "category": query["category"],
                "query": query["query"],
                "owner": query["owner"],
                "agentId": query["agentId"],
                "expectedChunkIds": sorted(set(expected)),
            }
        )
    with (out_dir / "queries-meta.jsonl").open("w", encoding="utf8") as handle:
        for row in query_rows:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    manifest = {
        "indexDir": str(index_dir),
        "queryFile": str(args.query_file),
        "modelDir": args.model_dir,
        "chunks": len(meta_rows),
        "dimension": int(vectors.shape[1]),
        "queries": len(query_rows),
        "categories": {category: sum(1 for row in query_rows if row["category"] == category) for category in categories},
        "elapsedMs": round((time.perf_counter() - started) * 1000, 1),
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
