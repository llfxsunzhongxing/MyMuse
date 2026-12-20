"""Plan-B ANN parameter, filtering, incremental and recovery benchmark.

Runs either on deterministic synthetic vectors (capacity/parameter checks) or
on a real BGE index produced by build_index.py. Reports Recall@10 against an
exact baseline, latency percentiles, filter behaviour, incremental maintenance
cost, recovery/checksum results and (when queries are available) hybrid
lexical/exact-key/ANN merge quality. All output stays local.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import sys
import time
import unicodedata
from collections import defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/agent_core"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from ann_backend import ExactFlat, IvfFlat, normalize_rows, recall_at_k  # noqa: E402


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["synthetic", "index"], default="synthetic")
    parser.add_argument("--synthetic", type=int, default=20000)
    parser.add_argument("--dim", type=int, default=512)
    parser.add_argument("--clusters", type=int, default=64)
    parser.add_argument("--seed", type=int, default=20261219)
    parser.add_argument("--queries", type=int, default=200)
    parser.add_argument("--k", type=int, default=10)
    parser.add_argument("--nlist", type=int, default=64)
    parser.add_argument("--nprobe-grid", default="1,4,8,16,32,64")
    parser.add_argument("--index-dir", default="")
    parser.add_argument("--corpus", help="Original JSONL for time and permission filters")
    parser.add_argument("--query-file", default="")
    parser.add_argument("--model-dir", default=os.getenv("MYMUSE_BGE_DIR", ""))
    parser.add_argument("--max-queries", type=int, default=0)
    parser.add_argument("--hybrid", action="store_true")
    parser.add_argument("--skip-incremental", action="store_true")
    parser.add_argument("--save-index", action="store_true")
    parser.add_argument("--output", required=True)
    return parser.parse_args()


def pct(values, q):
    return round(float(np.percentile(values, q)), 3) if values else None


def summarize_latency(values):
    return {
        "meanMs": round(float(np.mean(values)), 3) if values else None,
        "p50Ms": pct(values, 50),
        "p95Ms": pct(values, 95),
        "maxMs": round(float(np.max(values)), 3) if values else None,
    }


def make_synthetic(n, dim, clusters, seed):
    rng = np.random.default_rng(seed)
    centers = normalize_rows(rng.normal(size=(max(1, clusters), dim)).astype(np.float32))
    labels = rng.integers(0, len(centers), size=n)
    vectors = normalize_rows(centers[labels] + rng.normal(scale=0.35, size=(n, dim)).astype(np.float32))
    queries = []
    for _ in range(200):
        row = int(rng.integers(0, n))
        queries.append(normalize_rows(vectors[row : row + 1] + rng.normal(scale=0.15, size=(1, dim)))[0])
    return vectors, np.arange(n, dtype=np.int64), np.stack(queries), {"labels": labels}


def load_index_dir(directory: Path):
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf8"))
    vectors = np.load(directory / "vectors.npy")
    chunks = []
    with (directory / "chunks.jsonl").open("r", encoding="utf8") as handle:
        for line in handle:
            if line.strip():
                chunks.append(json.loads(line))
    return manifest, vectors, chunks


class EvalExact:
    """Exact baseline over append-only rows with an active mask."""

    def __init__(self, vectors, ids):
        self.vectors = normalize_rows(vectors).copy()
        self.ids = np.asarray(ids, dtype=np.int64).copy()
        self.active = np.ones(len(self.ids), dtype=bool)
        self.index = ExactFlat(self.vectors, self.ids, self.active)

    def sync(self):
        self.index = ExactFlat(self.vectors, self.ids, self.active)

    def append(self, vectors, ids):
        vectors = normalize_rows(vectors)
        self.vectors = np.concatenate([self.vectors, vectors], axis=0)
        self.ids = np.concatenate([self.ids, np.asarray(ids, dtype=np.int64)])
        self.active = np.concatenate([self.active, np.ones(len(ids), dtype=bool)])
        self.sync()

    def deactivate(self, ids):
        self.active &= ~np.isin(self.ids, np.asarray(ids, dtype=np.int64))
        self.sync()


def evaluate_search(exact: EvalExact, index: IvfFlat, queries, k, nprobe=None, allowed=None, filter_mode="filtered"):
    recalls = []
    latencies = []
    fallbacks = 0
    leaks = 0
    candidates = []
    for q in queries:
        expected = exact.index.search(q, k=k, allowed=allowed)
        result = index.search(q, k=k, allowed=allowed, nprobe=nprobe, filter_mode=filter_mode)
        recalls.append(recall_at_k(expected.ids, result.ids, k))
        latencies.append(result.latency_ms)
        fallbacks += int(result.fallback_exact)
        candidates.append(result.candidates)
        if allowed is not None and len(result.ids):
            lookup = {int(row_id): bool(ok) for row_id, ok in zip(exact.ids, allowed)}
            leaks += sum(1 for item in result.ids if not lookup.get(int(item), False))
    return {
        "recall@10": round(float(np.mean(recalls)), 6) if recalls else None,
        "recallMin": round(float(np.min(recalls)), 6) if recalls else None,
        "latency": summarize_latency(latencies),
        "fallbackRate": round(fallbacks / len(queries), 6) if len(queries) else 0,
        "leaks": leaks,
        "avgCandidates": round(float(np.mean(candidates)), 1) if candidates else 0,
    }


def disk_size(path: Path):
    return path.stat().st_size if path.exists() else 0


def run_synthetic(args, out_dir: Path):
    vectors, ids, query_pool, extra = make_synthetic(
        args.synthetic, args.dim, args.clusters, args.seed
    )
    rng = np.random.default_rng(args.seed + 1)
    queries = [query_pool[i % len(query_pool)] for i in range(args.queries)]
    exact = EvalExact(vectors, ids)
    nlist = max(1, min(args.nlist, len(ids) // 8 if len(ids) >= 8 else 1))
    build_started = time.perf_counter()
    index = IvfFlat(nlist=nlist, nprobe=8, seed=args.seed).build(vectors, ids)
    build_ms = (time.perf_counter() - build_started) * 1000
    probe_grid = [int(x) for x in args.nprobe_grid.split(",") if x.strip()]
    sweep = {}
    for nprobe in probe_grid:
        if nprobe > nlist:
            continue
        metrics = evaluate_search(exact, index, queries, args.k, nprobe=nprobe)
        metrics["nprobe"] = min(nprobe, nlist)
        metrics["probedFraction"] = round(min(nprobe, nlist) / nlist, 4)
        sweep[str(nprobe)] = metrics

    filters = {}
    base_ids = ids
    for visibility in (1.0, 0.1, 0.01, 0.001):
        if visibility >= 1.0:
            allowed = np.ones(len(ids), dtype=bool)
        else:
            take = max(1, int(len(ids) * visibility))
            chosen = rng.choice(len(ids), size=take, replace=False)
            allowed = np.zeros(len(ids), dtype=bool)
            allowed[chosen] = True
        modes = {}
        for mode in ("post", "filtered"):
            modes[mode] = evaluate_search(
                exact, index, queries[: min(50, len(queries))], args.k, nprobe=8,
                allowed=allowed, filter_mode=mode,
            )
        filters[f"{visibility:g}"] = {
            "allowedRows": int(allowed.sum()),
            "modes": modes,
        }

    incremental = {}
    if not args.skip_incremental:
        n = len(ids)
        add_n = max(1, n // 100)
        update_n = max(1, n // 20)
        withdraw_n = max(1, n // 20)
        next_id = n

        def random_vectors(count):
            centers = normalize_rows(rng.normal(size=(max(1, args.clusters), args.dim)).astype(np.float32))
            labels = rng.integers(0, len(centers), size=count)
            return normalize_rows(centers[labels] + rng.normal(scale=0.35, size=(count, args.dim)).astype(np.float32))

        def snapshot(label):
            before_rows = len(index.ids)
            active_rows = int(index.active.sum())
            metrics = evaluate_search(exact, index, queries[: min(50, len(queries))], args.k, nprobe=8)
            incremental[label] = {
                "rows": int(len(index.ids)),
                "activeRows": active_rows,
                "tombstoneRatio": round(1 - active_rows / max(1, len(index.ids)), 4),
                "rowsAddedSinceBuild": int(before_rows - n),
                **metrics,
            }

        snapshot("base")
        new_ids = np.arange(next_id, next_id + add_n, dtype=np.int64)
        next_id += add_n
        new_vecs = random_vectors(add_n)
        t0 = time.perf_counter()
        index.add(new_vecs, new_ids)
        exact.append(new_vecs, new_ids)
        incremental["add1pct"] = {
            "operationMs": round((time.perf_counter() - t0) * 1000, 3),
            **evaluate_search(exact, index, queries[: min(50, len(queries))], args.k, nprobe=8),
        }

        active_ids = index.ids[index.active]
        update_ids = rng.choice(active_ids, size=min(update_n, len(active_ids)), replace=False)
        update_vecs = random_vectors(len(update_ids))
        t0 = time.perf_counter()
        index.update(update_vecs, update_ids)
        exact.deactivate(update_ids)
        exact.append(update_vecs, update_ids)
        incremental["update5pct"] = {
            "operationMs": round((time.perf_counter() - t0) * 1000, 3),
            "updatedIds": int(len(update_ids)),
            **evaluate_search(exact, index, queries[: min(50, len(queries))], args.k, nprobe=8),
        }

        active_ids = index.ids[index.active]
        withdraw_ids = rng.choice(active_ids, size=min(withdraw_n, len(active_ids)), replace=False)
        t0 = time.perf_counter()
        index.deactivate(withdraw_ids)
        exact.deactivate(withdraw_ids)
        incremental["withdraw5pct"] = {
            "operationMs": round((time.perf_counter() - t0) * 1000, 3),
            "withdrawnIds": int(len(withdraw_ids)),
            **evaluate_search(exact, index, queries[: min(50, len(queries))], args.k, nprobe=8),
        }
        incremental["after"] = {
            "rows": int(len(index.ids)),
            "activeRows": int(index.active.sum()),
            "tombstoneRatio": round(1 - float(index.active.mean()), 4),
        }

    # Recovery and corruption checks on the post-incremental index.
    index_path = out_dir / "ivf_index.npz"
    save_meta = index.save(index_path)
    load_started = time.perf_counter()
    loaded = IvfFlat.load(index_path)
    load_ms = (time.perf_counter() - load_started) * 1000
    same = True
    for q in queries[:10]:
        a = index.search(q, k=args.k, nprobe=8)
        b = loaded.search(q, k=args.k, nprobe=8)
        same = same and np.array_equal(a.ids, b.ids)
    corrupt_path = out_dir / "ivf_index_corrupt.npz"
    shutil.copyfile(index_path, corrupt_path)
    with corrupt_path.open("r+b") as handle:
        handle.seek(0)
        first = handle.read(16)
        handle.seek(0)
        handle.write(bytes(b ^ 0xFF for b in first))
    corrupt_detected = False
    try:
        IvfFlat.load(corrupt_path)
    except Exception as error:  # noqa: BLE001
        corrupt_detected = "checksum" in str(error).lower()
    recovery = {
        "saved": save_meta,
        "fileBytes": disk_size(index_path),
        "loadMs": round(load_ms, 3),
        "identicalTop10": bool(same),
        "corruptDetected": corrupt_detected,
    }
    memory = {
        "vectorsBytes": int(index.vectors.nbytes),
        "idsBytes": int(index.ids.nbytes),
        "activeBytes": int(index.active.nbytes),
        "assignBytes": int(index.assign.nbytes),
        "centroidsBytes": int(index.centroids.nbytes),
        "listIndexBytes": int(sum(item.nbytes for item in index.lists)),
        "estimatedTotalBytes": int(
            index.vectors.nbytes
            + index.ids.nbytes
            + index.active.nbytes
            + index.assign.nbytes
            + index.centroids.nbytes
            + sum(item.nbytes for item in index.lists)
        ),
    }
    return {
        "mode": "synthetic",
        "config": vars(args),
        "dataset": {
            "vectors": len(ids),
            "dimension": args.dim,
            "clusters": args.clusters,
            "queries": len(queries),
        },
        "build": {"nlist": nlist, "buildMs": round(build_ms, 3)},
        "parameterSweep": sweep,
        "filters": filters,
        "incremental": incremental,
        "recovery": recovery,
        "memory": memory,
    }


# ---------------------------------------------------------------------------
# Hybrid lexical + exact key + ANN merge (real corpus queries)
# ---------------------------------------------------------------------------

TOKEN_RE = re.compile(r"[a-z0-9]+|[\u4e00-\u9fff]")
BUSINESS_ID_RE = re.compile(r"\b[A-Z]{2}-\d{4}-\d{5}\b")


def tokenize(text: str):
    normalized = unicodedata.normalize("NFKC", text).lower()
    words = [m.group(0) for m in TOKEN_RE.finditer(normalized)]
    terms = list(words)
    cjk = [w for w in words if len(w) == 1 and "\u4e00" <= w <= "\u9fff"]
    terms.extend(cjk[i] + cjk[i + 1] for i in range(len(cjk) - 1))
    return terms


def build_lexical(chunks):
    postings: dict[str, list[tuple[int, int]]] = defaultdict(list)
    doc_len = []
    for chunk in chunks:
        terms = tokenize(chunk.get("text") or "")
        doc_len.append(max(1, len(terms)))
        counts = defaultdict(int)
        for term in terms:
            counts[term] += 1
        for term, tf in counts.items():
            postings[term].append((int(chunk["chunkId"]), tf))
    total = len(chunks)
    idf = {term: float(np.log((total + 1) / (len(items) + 1)) + 1) for term, items in postings.items()}
    return {"postings": postings, "idf": idf, "docLen": doc_len, "total": total}


def lexical_scores(query: str, lexical, allowed_chunk_ids: set[int], top_n: int = 128):
    scores: dict[int, float] = defaultdict(float)
    for term in tokenize(query):
        items = lexical["postings"].get(term)
        if not items:
            continue
        weight = lexical["idf"].get(term, 1.0)
        for chunk_id, tf in items:
            if chunk_id in allowed_chunk_ids:
                scores[chunk_id] += weight * (1 + np.log(tf))
    if not scores:
        return []
    ranked = sorted(scores.items(), key=lambda item: (-item[1], item[0]))[:top_n]
    max_score = ranked[0][1] or 1.0
    return [(chunk_id, score / max_score) for chunk_id, score in ranked]


def fact_ranking_from_chunks(chunk_scores, chunk_to_facts, top_facts=8, extra_bonus=None):
    best: dict[tuple[str, int], float] = dict(extra_bonus or {})
    for chunk_id, score in chunk_scores:
        for fact in chunk_to_facts.get(int(chunk_id), []):
            key = (fact["factKey"], int(fact["revision"]))
            value = float(score)
            if extra_bonus and key in extra_bonus:
                value += extra_bonus[key]
            if key not in best or value > best[key]:
                best[key] = value
    ranked = sorted(best.items(), key=lambda item: (-item[1], item[0][0], item[0][1]))
    return [key for key, _ in ranked[:top_facts]]


def evaluate_hybrid(chunks, vectors, index, queries, args, out_dir: Path, records=None):
    from app import rank

    from functools import lru_cache
    from exact_reference import scope_facts, structured_candidates

    if not records:
        raise ValueError("Missing source facts")
    scopes = defaultdict(list)
    for record in records:
        scopes[(record["owner"], record["agentId"])].append(record)

    @lru_cache(maxsize=2)
    def permissions(owner, agent, valid, known):
        visible = scope_facts(scopes, owner, agent, valid, known)
        pairs = {(f["key"], f["revision"]) for f in visible}
        # A deduplicated chunk can belong to multiple owners or versions.
        links = {}
        for chunk in chunks:
            scoped = [f for f in chunk["facts"] if f["owner"] == owner and f["agentId"] == agent
                      and (f["factKey"], f["revision"]) in pairs]
            if scoped:
                links[int(chunk["chunkId"])] = scoped
        return links, visible
    lexical = build_lexical(chunks)

    selected = []
    seen_categories = defaultdict(int)
    per_category = max(1, (args.max_queries or 240) // 8)
    for query in queries:
        if seen_categories[query["category"]] >= per_category:
            continue
        seen_categories[query["category"]] += 1
        selected.append(query)
    if not selected:
        return None
    query_texts = [query["query"] for query in selected]
    started = time.perf_counter()
    encoded = []
    for start in range(0, len(query_texts), 16):
        block = rank.encode(
            args.model_dir,
            ["为这个句子生成表示以用于检索相关文章：" + text for text in query_texts[start:start + 16]],
        ).astype(np.float32)
        encoded.append(block)
    query_vectors = np.concatenate(encoded, axis=0)
    encode_ms = (time.perf_counter() - started) * 1000

    # exact chunk index restricted to scope mask, plus ANN index on the same vectors.
    all_ids = np.asarray([int(chunk["chunkId"]) for chunk in chunks], dtype=np.int64)
    exact = ExactFlat(vectors, all_ids)

    methods = ["lexical", "ann", "weightedMerge", "rrf", "exactHybrid"]
    hits = {method: 0 for method in methods}
    violations = defaultdict(int)
    complete = defaultdict(int)
    answerable = 0
    per_category = {method: defaultdict(lambda: [0, 0]) for method in methods}
    latencies = {method: [] for method in methods}
    ann_recalls = []
    scope_ms = []
    failures = defaultdict(lambda: defaultdict(int))
    for query, qvec in zip(selected, query_vectors):
        start_scope = time.perf_counter()
        chunk_to_facts, visible = permissions(query["owner"], query["agentId"],
                                               query["validAt"], query["knownAt"])
        allowed_ids = chunk_to_facts.keys()
        allowed_mask = np.zeros(len(chunks), dtype=bool)
        allowed_mask[np.fromiter(allowed_ids, dtype=np.int64)] = True
        scope_ms.append((time.perf_counter()-start_scope)*1000)
        allowed_pairs = {(item["key"], int(item["revision"])) for item in query.get("allowedVersions", [])}

        t0 = time.perf_counter()
        lex = lexical_scores(query["query"], lexical, allowed_ids)
        lex_facts = fact_ranking_from_chunks(lex, chunk_to_facts, 8)
        latencies["lexical"].append((time.perf_counter() - t0) * 1000)

        t0 = time.perf_counter()
        ann_res = index.search(qvec, k=64, allowed=allowed_mask, nprobe=8)
        ann_pairs = [(int(chunk_id), float(score)) for chunk_id, score in zip(ann_res.ids, ann_res.scores)]
        ann_facts = fact_ranking_from_chunks(ann_pairs, chunk_to_facts, 8)

        latencies["ann"].append((time.perf_counter()-t0)*1000)

        # Exact chunk baseline for chunk-level Recall@10 and exact hybrid.
        t0 = time.perf_counter()
        exact_res = exact.search(qvec, k=64, allowed=allowed_mask)
        ann_recalls.append(recall_at_k(exact_res.ids, ann_res.ids, 10))
        exact_pairs = [(int(chunk_id), float(score)) for chunk_id, score in zip(exact_res.ids, exact_res.scores)]
        exact_facts = fact_ranking_from_chunks(exact_pairs, chunk_to_facts, 8)

        exact_ms = (time.perf_counter()-t0)*1000
        t0 = time.perf_counter()
        bonus = {(key, revision): score for key, revision, score
                 in structured_candidates(query["query"], visible)}
        shared_ms = latencies["lexical"][-1] + (time.perf_counter()-t0)*1000
        def fuse(dense):
            scores = defaultdict(float)
            for cid, score in lex + dense:
                scores[cid] += 0.45 * score
            return fact_ranking_from_chunks(scores.items(), chunk_to_facts, 8, extra_bonus=bonus)

        t0 = time.perf_counter()
        weighted_facts = fuse(ann_pairs)
        latencies["weightedMerge"].append(shared_ms + latencies["ann"][-1] + (time.perf_counter()-t0)*1000)
        t0 = time.perf_counter()
        rrf_scores: dict[int, float] = defaultdict(float)
        for rank_index, (cid, _) in enumerate(lex, start=1):
            rrf_scores[cid] += 1.0 / (60 + rank_index)
        for rank_index, (cid, _) in enumerate(ann_pairs, start=1):
            rrf_scores[cid] += 1.0 / (60 + rank_index)
        rrf_facts = fact_ranking_from_chunks(
            sorted(rrf_scores.items(), key=lambda item: -item[1]), chunk_to_facts, 8, extra_bonus=bonus
        )

        latencies["rrf"].append(shared_ms + latencies["ann"][-1] + (time.perf_counter()-t0)*1000)
        t0 = time.perf_counter()
        exact_hybrid_facts = fuse(exact_pairs)
        latencies["exactHybrid"].append(shared_ms + exact_ms + (time.perf_counter()-t0)*1000)
        answerable += int(query["answerable"])
        forbidden = {(f["key"], f["revision"]) for f in query["mustExcludeVersions"]}
        for method, facts in (
            ("lexical", lex_facts),
            ("ann", ann_facts),
            ("weightedMerge", weighted_facts),
            ("rrf", rrf_facts),
            ("exactHybrid", exact_hybrid_facts),
        ):
            if forbidden.intersection(facts):
                violations[method] += 1
                failures[method][query["category"]] += 1
            if not query["answerable"]:
                continue
            if not allowed_pairs:
                raise ValueError("Answerable probe missing expected evidence")
            complete[method] += int(allowed_pairs.issubset(facts))
            hit = any(pair in allowed_pairs for pair in facts)
            hits[method] += int(hit)
            per_category[method][query["category"]][0] += int(hit)
            per_category[method][query["category"]][1] += 1

    result = {
        "queries": len(selected),
        "answerable": answerable,
        "negativeQueries": len(selected) - answerable,
        "scopePreparation": summarize_latency(scope_ms),
        "queryEncodeMs": round(encode_ms, 3),
        "chunkRecall@10": round(float(np.mean(ann_recalls)), 6) if ann_recalls else None,
        "methods": {},
    }
    for method in methods:
        result["methods"][method] = {
            "hit@8": hits[method],
            "allRequired@8": complete[method],
            "excludedCandidateQueries": violations[method],
            "excludedByCategory": dict(failures[method]),
            "hitRate@8": round(hits[method] / answerable, 6) if answerable else None,
            "latency": summarize_latency(latencies[method]),
            "byCategory": {
                category: {
                    "hits": counts[0],
                    "queries": counts[1],
                    "hitRate@8": round(counts[0] / counts[1], 6) if counts[1] else None,
                }
                for category, counts in sorted(per_category[method].items())
            },
        }
    base = result["methods"]["exactHybrid"]["hitRate@8"] or 0.0
    for method in ("ann", "weightedMerge", "rrf"):
        value = result["methods"][method]["hitRate@8"]
        result["methods"][method]["dropVsExactHybridPoints"] = (
            round((base - value) * 100, 3) if value is not None else None
        )
    return result


def run_index(args, out_dir: Path):
    directory = Path(args.index_dir)
    from audit_index import audit
    source = Path(args.corpus or json.loads((directory / "manifest.json").read_text(
        encoding="utf8"))["corpus"]["path"])
    audit(directory, source, Path(args.model_dir) if args.model_dir else None)
    manifest, vectors, chunks = load_index_dir(directory)
    ids = np.asarray([int(chunk["chunkId"]) for chunk in chunks], dtype=np.int64)
    rng = np.random.default_rng(args.seed)
    queries_path = Path(args.query_file) if args.query_file else None
    queries = []
    if queries_path and queries_path.exists():
        with queries_path.open("r", encoding="utf8") as handle:
            for line in handle:
                if line.strip():
                    queries.append(json.loads(line))
    if args.max_queries:
        queries = queries[: args.max_queries]
    query_vectors = None
    if args.hybrid and queries and args.model_dir:
        from app import rank

        query_vectors = []
        for start in range(0, len(queries), 16):
            block = rank.encode(
                args.model_dir,
                ["为这个句子生成表示以用于检索相关文章：" + item["query"] for item in queries[start:start + 16]],
            ).astype(np.float32)
            query_vectors.append(block)
        query_vectors = np.concatenate(query_vectors, axis=0)
    else:
        sample = rng.choice(len(ids), size=min(args.queries, len(ids)), replace=False)
        query_vectors = normalize_rows(
            np.asarray(vectors[sample], dtype=np.float32) + rng.normal(scale=0.15, size=(len(sample), vectors.shape[1]))
        )
    exact = EvalExact(vectors, ids)
    nlist = max(1, min(args.nlist, len(ids) // 8 if len(ids) >= 8 else 1))
    build_started = time.perf_counter()
    index = IvfFlat(nlist=nlist, nprobe=8, seed=args.seed).build(np.asarray(vectors, dtype=np.float32), ids)
    build_ms = (time.perf_counter() - build_started) * 1000
    probe_grid = [int(x) for x in args.nprobe_grid.split(",") if x.strip()]
    sweep = {}
    for nprobe in probe_grid:
        if nprobe > nlist:
            continue
        sweep[str(nprobe)] = {
            "nprobe": min(nprobe, nlist),
            "probedFraction": round(min(nprobe, nlist) / nlist, 4),
            **evaluate_search(exact, index, query_vectors, args.k, nprobe=nprobe),
        }
    saved_index = None
    if args.save_index:
        index_path = out_dir / "ivf_index_real.npz"
        save_meta = index.save(index_path)
        saved_index = {"path": str(index_path), "bytes": disk_size(index_path), "meta": save_meta}
    hybrid = None
    if args.hybrid and queries and args.model_dir:
        from exact_reference import read_jsonl
        records = read_jsonl(source, manifest["counts"]["records"])
        hybrid = evaluate_hybrid(
            chunks, np.asarray(vectors, dtype=np.float32), index, queries, args, out_dir, records
        )
    return {
        "mode": "index",
        "config": vars(args),
        "dataset": {
            "indexDir": str(directory),
            "corpusSha256": manifest.get("corpus", {}).get("sha256"),
            "counts": manifest.get("counts"),
            "vectors": len(ids),
            "dimension": int(vectors.shape[1]),
            "queries": len(query_vectors),
        },
        "build": {"nlist": nlist, "buildMs": round(build_ms, 3)},
        "savedIndex": saved_index,
        "parameterSweep": sweep,
        "hybrid": hybrid,
    }


def main():
    args = parse_args()
    out_path = Path(args.output)
    out_dir = out_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    if args.mode == "synthetic":
        report = run_synthetic(args, out_dir)
    else:
        if not args.index_dir:
            raise SystemExit("--index-dir is required in index mode")
        report = run_index(args, out_dir)
    report["environment"] = {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "numpy": np.__version__,
    }
    report["elapsedMs"] = round((time.perf_counter() - started) * 1000)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    summary = {
        "output": str(out_path),
        "mode": report["mode"],
        "elapsedMs": report["elapsedMs"],
        "dataset": report["dataset"],
    }
    if report.get("parameterSweep"):
        summary["parameterSweep"] = {
            key: {"recall@10": value["recall@10"], "p95Ms": value["latency"]["p95Ms"]}
            for key, value in report["parameterSweep"].items()
        }
    if report.get("filters"):
        summary["filters"] = {
            key: {
                mode: {
                    "recall@10": value["recall@10"],
                    "p95Ms": value["latency"]["p95Ms"],
                    "fallbackRate": value["fallbackRate"],
                    "leaks": value["leaks"],
                }
                for mode, value in value["modes"].items()
            }
            for key, value in report["filters"].items()
        }
    if report.get("hybrid"):
        summary["hybrid"] = {
            method: {
                "hitRate@8": value["hitRate@8"],
                "dropVsExactHybridPoints": value.get("dropVsExactHybridPoints"),
            }
            for method, value in report["hybrid"]["methods"].items()
        }
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
