"""Exact authorized dot-product reference for the synthetic scale-B corpus.

This is a local CPU reference implementation. It never calls external services.
Vectors are stored in a temporary memmap under the output directory and scanned
in blocks so the full similarity matrix is never materialized in memory.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import sys
import time
import unicodedata
from collections import defaultdict
from functools import lru_cache
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/agent_core"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_index import peak_rss_mib  # noqa: E402

ADDRESS_KEYS = {"住址", "家庭住址", "收货地址", "配送地址", "办公地址", "公司地址"}
MAILBOX_KEY = re.compile(r"(邮箱|邮件地址)$")


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", required=True)
    parser.add_argument("--queries", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model-dir", default=os.getenv("MYMUSE_BGE_DIR", ""))
    parser.add_argument("--batch", type=int, default=64)
    parser.add_argument("--query-batch", type=int, default=16)
    parser.add_argument("--block-chunks", type=int, default=8192)
    parser.add_argument("--top-chunks", type=int, default=1024)
    parser.add_argument("--top-facts", type=int, default=50)
    parser.add_argument("--max-queries", type=int, default=0)
    parser.add_argument("--max-records", type=int, default=0)
    parser.add_argument("--no-answer-threshold", type=float, default=0.70)
    parser.add_argument("--index-dir", default="")
    parser.add_argument("--save-vectors", action="store_true")
    return parser.parse_args()


def file_sha256(path: Path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def read_jsonl(path: Path, limit=0):
    rows = []
    with path.open("r", encoding="utf8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            rows.append(json.loads(line))
            if limit and len(rows) >= limit:
                break
    return rows


def chunk_text(text: str):
    points = list(text)
    chunks = []
    for start in range(0, len(points), 160):
        chunks.append("".join(points[start:start + 192]))
        if start + 192 >= len(points):
            break
    return chunks


def query_parts(text: str):
    yield from chunk_text(text)
    if len(text) <= 48 and re.search(r"谁|哪里|哪儿|怎么|如何", text):
        topic = re.sub(
            r"^(?:今[天晚]|明[天晚]|后天|[这本下上](?:周|星期|个?月)|周末)[，, ]*", "", text
        )
        if topic != text and len(topic) >= 4:
            yield topic


def normalize_text(text: str):
    return re.sub(r"[\s,，。；;、\u200b]+", "", unicodedata.normalize("NFKC", text).lower())


def retired_policies(addresses, mailboxes, selected):
    active_addresses = sorted(
        (
            normalize_text(fact["value"])
            for fact in selected
            if fact["key"] in ADDRESS_KEYS
            and fact["status"] == "active"
            and not fact.get("blocked")
        ),
        key=len,
        reverse=True,
    )
    retired_addresses = [
        normalize_text(value)
        for value in addresses
        if len(normalize_text(value)) >= 4 and normalize_text(value) not in active_addresses
    ]
    extensions = [value for value in active_addresses if any(r in value for r in retired_addresses)]

    def is_retired_address(text):
        if not retired_addresses:
            return False
        candidate = normalize_text(text)
        for value in extensions:
            candidate = candidate.replace(value, "\n")
        return any(value in candidate for value in retired_addresses)

    active_mailboxes = {
        fact["value"].strip().lower()
        for fact in selected
        if MAILBOX_KEY.search(fact["key"])
        and fact["status"] == "active"
        and not fact.get("blocked")
    }
    retired_mailboxes = {
        value.strip().lower() for value in mailboxes if value.strip().lower() not in active_mailboxes
    }
    mailbox_pattern = re.compile(r"[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}", re.I)

    def is_retired_mailbox(text):
        if not retired_mailboxes or "@" not in text:
            return False
        lowered = text.strip().lower()
        if lowered in retired_mailboxes:
            return True
        return any(match.group(0).lower() in retired_mailboxes for match in mailbox_pattern.finditer(text))

    return is_retired_address, is_retired_mailbox


def resolve_facts(selected, stale=()):
    by_key = {fact["key"]: fact for fact in selected}
    children = defaultdict(list)
    queue = []
    for fact in selected:
        fact["blocked"] = ["地址已变更"] if (fact["key"], fact["revision"]) in stale else []
        for dep in fact.get("depends") or []:
            target = by_key.get(dep["key"])
            if not target or target["revision"] != dep["revision"]:
                fact["blocked"].append(dep["key"])
            children[dep["key"]].append(fact)
        if fact["status"] != "active" or fact["blocked"]:
            queue.append(fact["key"])
    for source in selected:
        if source["status"] != "active" or (source["key"], source["revision"]) in stale:
            continue
        for target_key in source.get("suspends") or []:
            target = by_key.get(target_key)
            if target and source["key"] not in target["blocked"]:
                target["blocked"].append(source["key"])
                queue.append(target_key)
    seen = set(queue)
    for parent in queue:
        for child in children.get(parent, []):
            if parent not in child["blocked"]:
                child["blocked"].append(parent)
            if child["key"] not in seen:
                seen.add(child["key"])
                queue.append(child["key"])
    return selected


def scope_facts(records_by_scope, owner, agent, valid_at, known_at):
    records = records_by_scope.get((owner, agent), [])
    valid_ms = parse_time(valid_at)
    known_ms = parse_time(known_at)
    selected = {}
    addresses = set()
    mailboxes = set()
    for record in records:
        known = parse_time(record["knownAt"])
        if known > known_ms:
            continue
        start = parse_time(record["validFrom"])
        end = parse_time(record["validUntil"]) if record.get("validUntil") else float("inf")
        if record["factKey"] in ADDRESS_KEYS and start <= valid_ms and record.get("status") == "active":
            addresses.add(record["value"])
        if MAILBOX_KEY.search(record["factKey"]) and start <= valid_ms and record.get("status") == "active":
            if "@" in record["value"]:
                mailboxes.add(record["value"])
        if not (start <= valid_ms < end):
            continue
        current = selected.get(record["factKey"])
        if current is None or record["revision"] > current["revision"]:
            selected[record["factKey"]] = record
    facts = [
        {
            "key": record["factKey"],
            "revision": record["revision"],
            "value": record["value"],
            "nextStep": record.get("nextStep") or "",
            "status": record["status"],
            "layer": record["layer"],
            "depends": record.get("depends") or [],
            "suspends": record.get("suspends") or [],
            "validFrom": record["validFrom"],
            "id": record["id"],
            "businessId": record.get("businessId") or "",
        }
        for record in selected.values()
    ]
    resolve_facts(facts)
    retired_address, retired_mailbox = retired_policies(addresses, mailboxes, facts)
    stale = {
        (fact["key"], fact["revision"])
        for fact in facts
        if fact["layer"] in ("goal", "conclusion")
        and (retired_address(fact["value"]) or retired_address(fact["nextStep"]))
    }
    if stale:
        resolve_facts(facts, stale)
    usable = [
        fact
        for fact in facts
        if fact["status"] == "active" and not fact.get("blocked")
    ]
    return usable


@lru_cache(maxsize=65536)
def parse_time(value: str):
    from datetime import datetime, timezone

    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp() * 1000


def encode_texts(rank, directory, texts, batch):
    if not texts:
        return np.zeros((0, 0), dtype=np.float32)
    blocks = []
    for start in range(0, len(texts), batch):
        blocks.append(rank.encode(directory, texts[start:start + batch]).astype(np.float32))
        if (start // batch) % 10 == 0:
            print(
                json.dumps({"encoded": min(start + batch, len(texts)), "total": len(texts)}),
                flush=True,
            )
    return np.concatenate(blocks, axis=0)


def structured_candidates(text, visible):
    """Only user text and authorized facts are available here."""
    exact_tokens = set(re.findall(r"[A-Z]{2}-\d{4}-\d{5}", text))
    exact_tokens.update(
        match.group(0).lower()
        for match in re.finditer(
            r"[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}",
            text,
            re.I,
        )
    )
    structured_matches = [
        (fact["key"], fact["revision"], 1.0)
        for fact in visible
        if (fact.get("businessId") and fact["businessId"] in exact_tokens)
        or (fact.get("value") and fact["value"].strip().lower() in exact_tokens)
    ]
    if "依赖的上游记录" in text:
        visible_pairs = {(fact["key"], fact["revision"]) for fact in visible}
        match = re.match(r"^(.+?)依赖的上游记录", text)
        if match:
            topic = match.group(1).strip()
            for fact in visible:
                if topic in fact["key"] and fact.get("depends"):
                    structured_matches.append((fact["key"], fact["revision"], 1.0))
                    for dep in fact["depends"]:
                        pair = (dep.get("key"), dep.get("revision"))
                        if pair in visible_pairs:
                            structured_matches.append((pair[0], pair[1], 0.99))
    elif "当天关于" in text:
        match = re.match(r"^(\d{4}-\d{2}-\d{2}) 当天关于(.+?)的记录", text)
        if match:
            day, topic = match.group(1), match.group(2).strip()
            for fact in visible:
                if fact["validFrom"][:10] == day and topic in fact["key"]:
                    structured_matches.append((fact["key"], fact["revision"], 1.0))
    return structured_matches


def main():
    args = parse_args()
    if not args.model_dir:
        raise SystemExit("Set --model-dir or MYMUSE_BGE_DIR")
    os.environ["MYMUSE_BGE_DIR"] = args.model_dir
    from app import rank

    started = time.perf_counter()
    corpus_path = Path(args.corpus)
    queries_path = Path(args.queries)
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    records = read_jsonl(corpus_path, args.max_records)
    queries = read_jsonl(queries_path)
    if args.max_queries:
        queries = queries[: args.max_queries]
    if not records:
        raise SystemExit("Corpus is empty")
    if not queries:
        raise SystemExit("Queries are empty")

    records_by_scope = defaultdict(list)
    for record in records:
        records_by_scope[(record["owner"], record["agentId"])].append(record)

    # Build unique chunk texts and per-record chunk ids.
    chunk_ids = {}
    chunk_texts = []
    record_chunks = {}
    for record in records:
        text = record.get("text") or " ".join(
            part for part in [record["factKey"], record["value"], record.get("nextStep")] if part
        )
        ids = []
        for chunk in chunk_text(record["text"] if record.get("text") else text):
            vector_id = chunk_ids.get(chunk)
            if vector_id is None:
                vector_id = len(chunk_texts)
                chunk_ids[chunk] = vector_id
                chunk_texts.append(chunk)
            ids.append(vector_id)
        record_chunks[(record["owner"], record["agentId"], record["factKey"], record["revision"])] = ids

    print(json.dumps({"records": len(records), "uniqueChunks": len(chunk_texts)}), flush=True)
    tmp_dir = output_path.parent / (output_path.stem + ".tmp")
    vector_path = tmp_dir / "vectors.npy"
    reuse_dir = Path(args.index_dir) if args.index_dir else None
    if reuse_dir:
        from audit_index import audit
        audit(reuse_dir, corpus_path, Path(args.model_dir))
        vectors = np.load(reuse_dir / "vectors.npy", mmap_mode="r")
        if vectors.shape != (len(chunk_texts), rank._dimension(args.model_dir)):
            raise SystemExit(f"reused vector shape {vectors.shape} does not match chunks {len(chunk_texts)}")
        print(json.dumps({"reusedVectors": str(reuse_dir / "vectors.npy"), "rows": len(vectors)}), flush=True)
    else:
        tmp_dir.mkdir(parents=True, exist_ok=True)
        dimension = rank._dimension(args.model_dir)
        vectors = np.lib.format.open_memmap(
            vector_path, mode="w+", dtype="float32", shape=(len(chunk_texts), dimension)
        )
        for start in range(0, len(chunk_texts), args.batch):
            block = encode_texts(rank, args.model_dir, chunk_texts[start:start + args.batch], args.batch)
            vectors[start:start + len(block)] = block
        vectors.flush()
        encode_elapsed = time.perf_counter() - started
        print(json.dumps({"vectorized": len(chunk_texts), "elapsedMs": round(encode_elapsed * 1000)}), flush=True)

    # Map vector ids to fact versions.
    vector_facts = defaultdict(list)
    for record in records:
        key = (record["owner"], record["agentId"], record["factKey"], record["revision"])
        for vector_id in record_chunks[key]:
            vector_facts[vector_id].append(key)

    query_vectors = []
    fact_positions = {key: i for i, key in enumerate(record_chunks)}

    @lru_cache(maxsize=2)
    def authorized(owner, agent, valid_at, known_at):
        visible = scope_facts(records_by_scope, owner, agent, valid_at, known_at)
        mask = np.zeros(len(chunk_texts), dtype=bool)
        members = np.zeros(len(record_chunks), dtype=bool)
        for fact in visible:
            key = (owner, agent, fact["key"], fact["revision"])
            members[fact_positions[key]] = True
            mask[record_chunks[key]] = True
        return visible, np.packbits(mask), np.packbits(members)

    query_meta = []
    for query in queries:
        parts = list(query_parts(query["query"]))
        encoded = encode_texts(
            rank,
            args.model_dir,
            ["为这个句子生成表示以用于检索相关文章：" + part for part in parts],
            max(1, min(args.batch, 8)),
        )
        query_vectors.append(encoded)
        visible, allowed_vectors, search_versions = authorized(
            query["owner"], query["agentId"], query["validAt"], query["knownAt"])
        structured_matches = structured_candidates(query["query"], visible)
        query_meta.append(
            {
                "query": query,
                "searchVersions": search_versions,
                "allowedVectors": allowed_vectors,
                "structuredMatches": structured_matches,
            }
        )
    query_encode_elapsed = time.perf_counter() - started

    total_vectors = len(chunk_texts)
    top_chunks = max(16, args.top_chunks)
    results = []
    for batch_start in range(0, len(queries), args.query_batch):
        batch = query_meta[batch_start:batch_start + args.query_batch]
        max_parts = max(len(query_vectors[batch_start + i]) for i in range(len(batch)))
        flat_parts = []
        for i in range(len(batch)):
            parts = query_vectors[batch_start + i]
            for part_index in range(max_parts):
                flat_parts.append(parts[min(part_index, len(parts) - 1)])
        batch_q = np.stack(flat_parts)  # (qb * max_parts, dim)
        masks = [np.unpackbits(meta["allowedVectors"], count=total_vectors).view(bool)
                 for meta in batch]
        best_scores = [np.full(top_chunks, -np.inf, dtype=np.float32) for _ in batch]
        best_ids = [np.full(top_chunks, -1, dtype=np.int64) for _ in batch]
        for block_start in range(0, total_vectors, args.block_chunks):
            block_end = min(total_vectors, block_start + args.block_chunks)
            matrix = np.asarray(vectors[block_start:block_end], dtype=np.float32)
            scores = (matrix @ batch_q.T).reshape(block_end - block_start, len(batch), max_parts).max(axis=2)
            for index, meta in enumerate(batch):
                mask_block = masks[index][block_start:block_end]
                if not mask_block.any():
                    continue
                column = scores[:, index].copy()
                column[~mask_block] = -np.inf
                k = min(top_chunks, block_end - block_start)
                local = (
                    np.arange(block_end - block_start)
                    if k >= block_end - block_start
                    else np.argpartition(column, -k)[-k:]
                )
                local_scores = column[local]
                local_ids = local + block_start
                merged_scores = np.concatenate([best_scores[index], local_scores])
                merged_ids = np.concatenate([best_ids[index], local_ids])
                keep = np.argpartition(merged_scores, -top_chunks)[-top_chunks:]
                best_scores[index] = merged_scores[keep]
                best_ids[index] = merged_ids[keep]
        for index, meta in enumerate(batch):
            query = meta["query"]
            allowed_pairs = {
                (item["key"], item["revision"]) for item in query.get("allowedVersions", [])
            }
            must_exclude_pairs = {
                (item["key"], item["revision"]) for item in query.get("mustExcludeVersions", [])
            }
            fact_scores = {}
            order = np.argsort(-best_scores[index])
            for position in order:
                score = float(best_scores[index][position])
                vector_id = int(best_ids[index][position])
                if vector_id < 0 or not np.isfinite(score):
                    continue
                for fact_key in vector_facts.get(vector_id, []):
                    owner, agent, key, revision = fact_key
                    if owner != query["owner"] or agent != query["agentId"]:
                        continue
                    position = fact_positions[(owner, agent, key, revision)]
                    if not (meta["searchVersions"][position // 8] & (128 >> (position % 8))):
                        continue
                    current = fact_scores.get((key, revision))
                    if current is None or score > current:
                        fact_scores[(key, revision)] = score
            # Direct business-key / structured date / dependency channels mirror
            # the production read path; they never cross the authorized scope.
            for key, revision, bonus in meta.get("structuredMatches", []):
                pair = (key, revision)
                fact_scores[pair] = max(fact_scores.get(pair, -1.0), bonus)
            ranked = sorted(
                fact_scores.items(), key=lambda item: (-item[1], item[0][0], item[0][1])
            )
            top_facts = ranked[: args.top_facts]
            top8 = top_facts[:8]
            top_pairs = {(key, revision) for (key, revision), _score in top8}
            hit = any(
                (item["key"], item["revision"]) in top_pairs
                for item in query.get("allowedVersions", [])
            )
            leaked = [
                {"key": key, "revision": revision}
                for (key, revision), _score in top8
                if (key, revision) in must_exclude_pairs
            ]
            first_rank = None
            for rank_index, ((key, revision), _score) in enumerate(top_facts, start=1):
                if (key, revision) in allowed_pairs:
                    first_rank = rank_index
                    break
            top_score = top_facts[0][1] if top_facts else 0.0
            results.append(
                {
                    "id": query["id"],
                    "category": query["category"],
                    "answerable": query.get("answerable", True),
                    "allRequired@8": allowed_pairs <= top_pairs if query.get("answerable", True) else None,
                    "hit@8": hit if query.get("answerable", True) else None,
                    "firstRank": first_rank,
                    "leakedExcluded": leaked,
                    "falseAnswer": (
                        not query.get("answerable", True)
                        and top_score >= args.no_answer_threshold
                    ),
                    "topScore": round(top_score, 6),
                    "top8": [
                        {
                            "key": key,
                            "revision": revision,
                            "score": round(float(score), 6),
                        }
                        for (key, revision), score in top8
                    ],
                }
            )
        print(
            json.dumps({"scored": min(batch_start + len(batch), len(queries)), "total": len(queries)}),
            flush=True,
        )

    by_category = {}
    for category in sorted({item["category"] for item in results}):
        rows = [item for item in results if item["category"] == category]
        answerable = [item for item in rows if item["answerable"]]
        hits = sum(1 for item in answerable if item["hit@8"])
        ranks = [item["firstRank"] for item in answerable if item["firstRank"]]
        by_category[category] = {
            "queries": len(rows),
            "answerable": len(answerable),
            "hit@8": hits,
            "hitRate@8": round(hits / len(answerable), 6) if answerable else None,
            "mrr": round(sum(1 / rank for rank in ranks) / len(answerable), 6) if answerable else None,
            "leakedExcluded": sum(len(item["leakedExcluded"]) for item in rows),
            "falseAnswer": sum(1 for item in rows if item["falseAnswer"]),
            "avgTopScore": round(sum(item["topScore"] for item in rows) / len(rows), 6) if rows else 0,
        }
    answerable_results = [item for item in results if item["answerable"]]
    hit_total = sum(1 for item in answerable_results if item["hit@8"])
    elapsed = time.perf_counter() - started
    model_dir = Path(args.model_dir)
    report = {
        "synthetic": True,
        "python": platform.python_version(),
        "platform": platform.platform(),
        "modelDir": str(model_dir),
        "modelFiles": {
            name: file_sha256(model_dir / name)
            for name in ("model_quantized.onnx", "tokenizer.json")
            if (model_dir / name).exists()
        },
        "corpus": {
            "path": str(corpus_path),
            "sha256": file_sha256(corpus_path),
            "records": len(records),
        },
        "queries": {
            "path": str(queries_path),
            "sha256": file_sha256(queries_path),
            "count": len(queries),
        },
        "settings": {
            "batch": args.batch,
            "queryBatch": args.query_batch,
            "blockChunks": args.block_chunks,
            "topChunks": args.top_chunks,
            "topFacts": args.top_facts,
            "noAnswerThreshold": args.no_answer_threshold,
            "chunk": "192 code points stride 160",
        },
        "uniqueChunks": len(chunk_texts),
        "elapsedMs": {
            "encodeAndQueryPrep": round(query_encode_elapsed * 1000),
            "total": round(elapsed * 1000),
        },
        "peakRssMiB": peak_rss_mib(),
        "metrics": {
            "answerable": len(answerable_results),
            "hit@8": hit_total,
            "hitRate@8": round(hit_total / len(answerable_results), 6) if answerable_results else None,
            "byCategory": by_category,
        },
        "results": results,
    }
    output_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(
        json.dumps(
            {
                "output": str(output_path),
                "queries": len(results),
                "hitRate@8": report["metrics"]["hitRate@8"],
                "elapsedMs": report["elapsedMs"]["total"],
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    if not reuse_dir and not args.save_vectors:
        try:
            vector_path.unlink()
            tmp_dir.rmdir()
        except OSError:
            pass


if __name__ == "__main__":
    main()
