"""Authorized chunk Recall@10 on a single current capacity snapshot.

Only the synthetic capacity layout (one active revision per key) is accepted.
The reference and IVF use the identical mask and query embeddings. No answer
labels are consumed. All reported latency excludes startup and embedding.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import time

import numpy as np

from ann_backend import IvfFlat
from audit_index import audit, require
from build_index import atomic_write_json, file_sha256

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/agent_core"))


def mask_for(index, corpus, owner, agent, at, count):
    mask = np.zeros(count, dtype=bool)
    dependencies = []
    keys = set()
    with (index / "facts.jsonl").open(encoding="utf8") as links, corpus.open(encoding="utf8") as data:
        for line, source in zip(links, data, strict=True):
            item, row = json.loads(line), json.loads(source)
            if (row["owner"], row["agentId"]) != (owner, agent):
                continue
            key = row["factKey"]
            require(row["revision"] == 1 and key not in keys and row["status"] == "active"
                    and not row["suspends"] and row["validFrom"] <= at and row["knownAt"] <= at
                    and not row["validUntil"], "Only complete, active capacity snapshots supported")
            keys.add(key)
            dependencies.extend(row["depends"])
            mask[item["chunkIds"]] = True
    require(keys and all(d["key"] in keys and d["revision"] == 1 for d in dependencies),
            "Missing dependency")
    return mask, len(keys)


def compact_snapshot(index, corpus, model, scope):
    from compact_index import validate
    from build_index import chunk_text

    state = json.loads((index / "compact.json").read_text())
    identity = state["identity"]
    require(state["done"] and identity["source"] == file_sha256(corpus), "Corpus mismatch")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        require(identity["model"][name] == file_sha256(model / name), "Model mismatch")
    n = sum(page["chunks"] for page in state["pages"])
    dim = identity["dimension"]
    vectors = np.empty((n, dim), dtype=np.float16)
    mask = np.zeros(n, dtype=bool)
    cursor = facts = records = 0
    keys = set()
    deps = []
    with corpus.open("rb") as src:
        for i, meta in enumerate(state["pages"]):
            path = index / f"{i:06d}.npz"
            validate(path, meta, dim)
            require(src.tell() == meta["start"], "Wrong page start")
            with np.load(path, allow_pickle=False) as page:
                vectors[cursor:cursor+meta["chunks"]] = page["vectors"]
                offsets = page["offsets"]
            for start, end in zip(offsets[:-1], offsets[1:]):
                row = json.loads(src.readline())
                records += 1
                require(end - start == len(chunk_text(row["text"])), "Wrong chunk count")
                if (row["owner"], row["agentId"]) != scope[:2]:
                    continue
                key = row["factKey"]
                require(row["revision"] == 1 and key not in keys and row["status"] == "active"
                        and not row["suspends"] and row["validFrom"] <= scope[2]
                        and row["knownAt"] <= scope[2] and not row["validUntil"], "Unsupported state")
                keys.add(key)
                deps.extend(row["depends"])
                mask[cursor+start:cursor+end] = True
                facts += 1
            require(src.tell() == meta["end"], "Wrong page end")
            cursor += meta["chunks"]
        require(not src.read(1), "Missing pages")
    require(facts and all(d["key"] in keys and d["revision"] == 1 for d in deps), "Dependency")
    return vectors, mask, facts, {"facts": records, "corpus": identity["source"], "chunks": n,
                                "format": "float16-no-dedup", "pages": len(state["pages"]),
                                "manifestHash": file_sha256(index / "compact.json")}


def topk(scores, count=10):
    selected = np.argpartition(scores, -count)[-count:]
    threshold = scores[selected].min()
    above = np.flatnonzero(scores > threshold)
    ties = np.flatnonzero(scores == threshold)
    return np.concatenate((above, ties[:count-len(above)]))


def evaluate(vectors, mask, query_vectors, nlist, probes):
    require(int(mask.sum()) >= 10 and min(probes) >= 1 and max(probes) <= nlist, "Invalid sweep")
    t = time.perf_counter()
    index = IvfFlat(nlist=nlist)
    # Train only on a bounded sample. Keep vectors memory mapped.
    rng = np.random.default_rng(20261220)
    sample = rng.choice(np.flatnonzero(mask), min(int(mask.sum()), nlist*32), replace=False)
    index.centroids = index._train_centroids(vectors[sample].astype(np.float32))
    index.vectors = vectors
    index.dimension = vectors.shape[1]
    index.ids = np.arange(len(vectors), dtype=np.int64)
    index.active = np.ones(len(vectors), dtype=bool)
    index.assign = index._assign_rows(vectors)
    index.lists = [np.flatnonzero(index.assign == i) for i in range(len(index.centroids))]
    build = time.perf_counter()-t
    exact = []
    t = time.perf_counter()
    for start in range(0, len(query_vectors), 16):
        block = query_vectors[start:start+16]
        scores = np.empty((len(vectors), len(block)), dtype=np.float32)
        for offset in range(0, len(vectors), 8192):
            scores[offset:offset+8192] = vectors[offset:offset+8192].astype(np.float32, copy=False) @ block.T
        scores[~mask] = -np.inf
        exact.extend(topk(row) for row in scores.T)
    exact_seconds = time.perf_counter()-t
    results = {}
    for probe in probes:
        latencies, overlaps, candidates = [], [], []
        fallback = 0
        for q, expected in zip(query_vectors, exact, strict=True):
            hit = index.search(q, k=10, allowed=mask, nprobe=probe)
            require(mask[hit.ids].all(), "Unauthorized chunk")
            latencies.append(hit.latency_ms)
            candidates.append(hit.candidates)
            overlaps.append(len(set(hit.ids) & set(expected))/10)
            fallback += int(hit.fallback_exact)
        results[probe] = {"recallAt10": round(float(np.mean(overlaps)), 5),
                          "p95Ms": round(float(np.percentile(latencies, 95)), 3),
                          "meanCandidates": round(float(np.mean(candidates))),
                          "exactFallback": fallback}
    return {"buildSeconds": round(build, 3), "batchExactSeconds": round(exact_seconds, 3),
            "nlist": nlist, "queries": len(exact), "probes": results}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=Path, required=True)
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--queries", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", type=Path, default=os.getenv("MYMUSE_BGE_DIR"))
    parser.add_argument("--limit", type=int, default=96)
    parser.add_argument("--nlist", type=int, default=128)
    parser.add_argument("--probes", default="8,16,32,64")
    args = parser.parse_args()
    from app import rank

    t = time.perf_counter()
    queries = [json.loads(line) for line in args.queries.read_text(encoding="utf8").splitlines()]
    scope = ("scale-user", "default", "2026-12-19T00:00:00.000Z")
    texts = list(dict.fromkeys(q["query"] for q in queries if
                 (q["owner"], q["agentId"], q["validAt"]) == scope and q["knownAt"] == scope[2]))
    require(args.limit > 0 and len(texts) >= args.limit, "Insufficient unique queries")
    if (args.index / "compact.json").exists():
        vectors, mask, facts, report = compact_snapshot(args.index, args.corpus, args.model, scope)
    else:
        report = audit(args.index, args.corpus, args.model)
        report["format"] = "float32-deduplicated"
        vectors = np.load(args.index / "vectors.npy", mmap_mode="r")
        mask, facts = mask_for(args.index, args.corpus, *scope, len(vectors))
    embedded = np.concatenate([rank.encode(str(args.model),
        ["为这个句子生成表示以用于检索相关文章：" + text for text in texts[i:min(args.limit,i+16)]])
        for i in range(0, args.limit, 16)])
    report.update({"queryFile": file_sha256(args.queries), "authorizedFacts": facts,
                   "authorizedChunks": int(mask.sum()), "excludedChunks": int((~mask).sum()),
                   "setupSeconds": round(time.perf_counter()-t, 3)})
    print(json.dumps(report), flush=True)
    report.update(evaluate(vectors, mask, embedded, args.nlist, list(map(int, args.probes.split(",")))))
    print(json.dumps(report), flush=True)
    atomic_write_json(args.output, report)


if __name__ == "__main__":
    main()
