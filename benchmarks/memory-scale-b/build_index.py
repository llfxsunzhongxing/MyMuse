"""Checkpointed batch builder for the plan-B synthetic scale corpus.

Encodes unique fact chunks with the local BGE model into a memmap, records
per-batch checkpoints so an interrupted build can resume from the last
confirmed batch, and writes resource accounting that separates facts,
chunks and vectors. It never contacts external services and only operates on
synthetic corpora under the isolated D: workspace.
"""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import platform
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/agent_core"))


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model-dir", default=os.getenv("MYMUSE_BGE_DIR", ""))
    parser.add_argument("--batch", type=int, default=32)
    parser.add_argument("--max-records", type=int, default=0)
    parser.add_argument("--max-chunks", type=int, default=0)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--checkpoint-every", type=int, default=5)
    parser.add_argument("--stop-after-chunks", type=int, default=0)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--threads", type=int, default=0)
    parser.add_argument("--sort-by-length", action="store_true")
    return parser.parse_args()


_WORKER_RANK = None


def _init_worker(model_dir: str, threads: int):
    global _WORKER_RANK
    if threads > 0:
        os.environ["MYMUSE_BGE_THREADS"] = str(threads)
    os.environ["MYMUSE_BGE_DIR"] = model_dir
    from app import rank

    rank.load_model(model_dir)
    _WORKER_RANK = rank


def _encode_task(task):
    start, end, texts, model_dir = task
    block = _WORKER_RANK.encode(model_dir, texts).astype(np.float32)
    return start, end, block


def _encode_indices_task(task):
    indices, texts, model_dir = task
    block = _WORKER_RANK.encode(model_dir, texts).astype(np.float32)
    return indices, block


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def peak_rss_mib() -> float:
    if os.name == "nt":
        from ctypes import wintypes

        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        try:
            function = ctypes.windll.kernel32.K32GetProcessMemoryInfo
            function.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
            function.restype = wintypes.BOOL
            handle = ctypes.windll.kernel32.GetCurrentProcess()
            if function(handle, ctypes.byref(counters), counters.cb):
                return round(counters.PeakWorkingSetSize / 1024 / 1024, 1)
        except Exception:  # noqa: BLE001
            pass
        return 0.0
    import resource

    value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # Linux/macOS report KiB.
    return round(value / 1024, 1)


def chunk_text(text: str):
    points = list(text)
    chunks = []
    for start in range(0, len(points), 160):
        chunks.append("".join(points[start:start + 192]))
        if start + 192 >= len(points):
            break
    return chunks


def atomic_write_json(path: Path, payload: dict):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
    os.replace(tmp, path)


def main():
    args = parse_args()
    if args.batch <= 0 or min(args.max_records, args.max_chunks) < 0:
        raise ValueError("Invalid corpus limits or batch size")
    if not args.model_dir:
        raise SystemExit("Set --model-dir or MYMUSE_BGE_DIR")
    os.environ["MYMUSE_BGE_DIR"] = args.model_dir
    if args.threads > 0:
        os.environ["MYMUSE_BGE_THREADS"] = str(args.threads)
    from app import rank

    started = time.perf_counter()
    corpus_path = Path(args.corpus)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    corpus_sha = file_sha256(corpus_path)
    # Stream records instead of retaining the full corpus object graph in memory;
    # 300k records otherwise add several hundred MiB alongside the chunk map.
    chunk_ids: dict[str, int] = {}
    chunk_texts: list[str] = []
    chunk_facts: list[list[dict]] = []
    fact_rows: dict[tuple, dict] = {}
    records_count = 0
    with corpus_path.open("r", encoding="utf8") as corpus_handle:
        for line in corpus_handle:
            line = line.strip()
            if not line:
                continue
            record = json.loads(line)
            text = record.get("text") or " ".join(
                part for part in [record["factKey"], record["value"], record.get("nextStep")] if part
            )
            fact_key = (record["owner"], record["agentId"], record["factKey"], record["revision"])
            parts = chunk_text(text)
            if args.max_chunks and len(chunk_texts) + sum(part not in chunk_ids for part in set(parts)) > args.max_chunks:
                break
            records_count += 1
            ids = []
            for chunk_no, chunk in enumerate(parts):
                vector_id = chunk_ids.get(chunk)
                if vector_id is None:
                    vector_id = len(chunk_texts)
                    chunk_ids[chunk] = vector_id
                    chunk_texts.append(chunk)
                    chunk_facts.append([])
                ids.append(vector_id)
                chunk_facts[vector_id].append(
                    {
                        "owner": record["owner"],
                        "agentId": record["agentId"],
                        "factKey": record["factKey"],
                        "revision": record["revision"],
                        "chunkNo": chunk_no,
                    }
                )
            if fact_key not in fact_rows:
                fact_rows[fact_key] = {
                    "owner": record["owner"],
                    "agentId": record["agentId"],
                    "factKey": record["factKey"],
                    "revision": record["revision"],
                    "businessId": record.get("businessId"),
                    "domain": record.get("domain"),
                    "chunkIds": ids,
                    "text": text,
                }
            if args.max_records and records_count >= args.max_records:
                break
    if records_count == 0:
        raise SystemExit("Corpus is empty")
    total_chunks = len(chunk_texts)
    if args.max_chunks:
        total_chunks = min(total_chunks, args.max_chunks)

    dimension = rank._dimension(args.model_dir)
    model_dir = Path(args.model_dir)
    model_files = {
        name: file_sha256(model_dir / name)
        for name in ("model_quantized.onnx", "tokenizer.json")
        if (model_dir / name).exists()
    }
    vector_path = out / "vectors.npy"
    checkpoint_path = out / "checkpoint.json"
    manifest_path = out / "manifest.json"

    start_chunk = 0
    completed_batches = 0
    resumed = False
    if args.resume and checkpoint_path.exists() and vector_path.exists():
        checkpoint = json.loads(checkpoint_path.read_text(encoding="utf8"))
        if (
            checkpoint.get("corpusSha256") == corpus_sha
            and checkpoint.get("modelFiles") == model_files
            and checkpoint.get("dimension") == dimension
            and checkpoint.get("totalChunks") == total_chunks
            and bool(checkpoint.get("sortByLength", False)) == bool(args.sort_by_length)
        ):
            start_chunk = int(checkpoint["nextChunk"])
            completed_batches = int(checkpoint.get("completedBatches", 0))
            if args.batch <= 0 or checkpoint.get("batchSize", args.batch) != args.batch:
                raise ValueError("Batch size changed; use original batch or a fresh directory")
            if args.sort_by_length and start_chunk != min(total_chunks, completed_batches * args.batch):
                raise ValueError("Incompatible sorted checkpoint; refusing to skip chunks")
            probe = np.load(vector_path, mmap_mode="r")
            if probe.shape != (total_chunks, dimension) or probe.dtype != np.float32:
                raise ValueError("Incompatible vector file")
            del probe
            resumed = True
            print(
                json.dumps({"resume": True, "nextChunk": start_chunk, "totalChunks": total_chunks}),
                flush=True,
            )
        else:
            raise ValueError("Checkpoint mismatch; preserve existing index and select a fresh directory")
    if not resumed and any(p.exists() for p in (vector_path, checkpoint_path, manifest_path)):
        raise FileExistsError("Use --resume or a fresh index directory")

    vectors = np.lib.format.open_memmap(
        vector_path,
        mode="r+" if resumed else "w+",
        dtype="float32",
        shape=(total_chunks, dimension),
    )

    def write_checkpoint(next_chunk: int, batches: int, done: bool):
        payload = {
            "corpus": str(corpus_path),
            "corpusSha256": corpus_sha,
            "modelFiles": model_files,
            "dimension": dimension,
            "totalChunks": total_chunks,
            "nextChunk": next_chunk,
            "completedBatches": batches,
            "batchSize": args.batch,
            "sortByLength": bool(args.sort_by_length),
            "done": done,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
            "elapsedMs": round((time.perf_counter() - started) * 1000),
            "peakRssMiB": peak_rss_mib(),
        }
        atomic_write_json(checkpoint_path, payload)

    next_chunk = start_chunk
    batch_index = completed_batches
    encode_started = time.perf_counter()
    encoded_this_run = 0
    if args.sort_by_length:
        # Sort chunks by text length so batches avoid padding every short chunk
        # to the longest chunk in a mixed batch. Vectors are scattered back to
        # their original chunk ids and checkpoints track contiguous batch order.
        order = sorted(range(total_chunks), key=lambda index: (len(chunk_texts[index]), index))
        batch_count = (total_chunks + args.batch - 1) // args.batch
        start_batch = completed_batches if resumed else 0
        end_batch = batch_count
        if args.stop_after_chunks:
            target_batches = (args.stop_after_chunks + args.batch - 1) // args.batch
            end_batch = min(batch_count, max(start_batch, target_batches))

        def batch_indices(batch: int):
            return order[batch * args.batch : min(total_chunks, (batch + 1) * args.batch)]

        def coverage(batch: int):
            return min(total_chunks, batch * args.batch)

        if args.workers > 1:
            from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait

            completed_set: set[int] = set()
            next_batch = start_batch
            with ProcessPoolExecutor(
                max_workers=args.workers,
                initializer=_init_worker,
                initargs=(args.model_dir, args.threads),
            ) as pool:
                pending = {}
                cursor = start_batch

                def submit_batch():
                    nonlocal cursor
                    if cursor >= end_batch:
                        return False
                    batch = cursor
                    cursor += 1
                    indices = batch_indices(batch)
                    future = pool.submit(
                        _encode_indices_task,
                        (indices, [chunk_texts[i] for i in indices], args.model_dir),
                    )
                    pending[future] = batch
                    return True

                for _ in range(args.workers * 2):
                    if not submit_batch():
                        break
                while pending:
                    done, _ = wait(pending.keys(), return_when=FIRST_COMPLETED)
                    for future in done:
                        batch = pending.pop(future)
                        indices, block = future.result()
                        if block.shape != (len(indices), dimension):
                            raise RuntimeError("unexpected embedding shape")
                        vectors[np.asarray(indices, dtype=np.int64)] = block
                        encoded_this_run += len(indices)
                        completed_set.add(batch)
                        while next_batch in completed_set:
                            completed_set.remove(next_batch)
                            next_batch += 1
                            batch_index = next_batch
                            if batch_index % max(1, args.checkpoint_every) == 0:
                                vectors.flush()
                                next_chunk = coverage(next_batch)
                                write_checkpoint(next_chunk, batch_index, False)
                                print(
                                    json.dumps(
                                        {
                                            "checkpoint": next_chunk,
                                            "totalChunks": total_chunks,
                                            "elapsedMs": round((time.perf_counter() - encode_started) * 1000),
                                        }
                                    ),
                                    flush=True,
                                )
                        submit_batch()
        else:
            for batch in range(start_batch, end_batch):
                indices = batch_indices(batch)
                block = rank.encode(args.model_dir, [chunk_texts[i] for i in indices]).astype(np.float32)
                if block.shape != (len(indices), dimension):
                    raise RuntimeError("unexpected embedding shape")
                vectors[np.asarray(indices, dtype=np.int64)] = block
                encoded_this_run += len(indices)
                batch_index = batch + 1
                if batch_index % max(1, args.checkpoint_every) == 0:
                    vectors.flush()
                    next_chunk = coverage(batch_index)
                    write_checkpoint(next_chunk, batch_index, False)
                    print(
                        json.dumps(
                            {
                                "checkpoint": next_chunk,
                                "totalChunks": total_chunks,
                                "elapsedMs": round((time.perf_counter() - encode_started) * 1000),
                            }
                        ),
                        flush=True,
                    )
        next_chunk = total_chunks if batch_index >= batch_count else coverage(batch_index)
        if args.stop_after_chunks and end_batch < batch_count:
            vectors.flush()
            write_checkpoint(next_chunk, batch_index, False)
            print(json.dumps({"stoppedForResumeTest": next_chunk}), flush=True)
            return
    elif args.workers > 1:
        from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait

        target = total_chunks
        if args.stop_after_chunks:
            target = min(total_chunks, max(start_chunk, args.stop_after_chunks))
        batch_starts = list(range(start_chunk, target, args.batch))
        completed_starts: dict[int, int] = {}
        with ProcessPoolExecutor(
            max_workers=args.workers,
            initializer=_init_worker,
            initargs=(args.model_dir, args.threads),
        ) as pool:
            pending = {}
            cursor = 0

            def submit_next():
                nonlocal cursor
                if cursor >= len(batch_starts):
                    return False
                start = batch_starts[cursor]
                cursor += 1
                end = min(total_chunks, start + args.batch)
                future = pool.submit(_encode_task, (start, end, chunk_texts[start:end], args.model_dir))
                pending[future] = (start, end)
                return True

            for _ in range(args.workers * 2):
                if not submit_next():
                    break
            while pending:
                done, _ = wait(pending.keys(), return_when=FIRST_COMPLETED)
                for future in done:
                    start, end = pending.pop(future)
                    _, _, block = future.result()
                    if block.shape != (end - start, dimension):
                        raise RuntimeError("unexpected embedding shape")
                    vectors[start:end] = block
                    encoded_this_run += end - start
                    completed_starts[start] = end
                    while next_chunk in completed_starts:
                        next_chunk = completed_starts.pop(next_chunk)
                        batch_index += 1
                        if batch_index % max(1, args.checkpoint_every) == 0:
                            vectors.flush()
                            write_checkpoint(next_chunk, batch_index, False)
                            print(
                                json.dumps(
                                    {
                                        "checkpoint": next_chunk,
                                        "totalChunks": total_chunks,
                                        "elapsedMs": round((time.perf_counter() - encode_started) * 1000),
                                    }
                                ),
                                flush=True,
                            )
                    submit_next()
        if args.stop_after_chunks and next_chunk >= args.stop_after_chunks:
            vectors.flush()
            write_checkpoint(next_chunk, batch_index, False)
            print(json.dumps({"stoppedForResumeTest": next_chunk}), flush=True)
            return
    else:
        while next_chunk < total_chunks:
            end = min(total_chunks, next_chunk + args.batch)
            block = rank.encode(args.model_dir, chunk_texts[next_chunk:end]).astype(np.float32)
            if block.shape != (end - next_chunk, dimension):
                raise RuntimeError("unexpected embedding shape")
            vectors[next_chunk:end] = block
            encoded_this_run += end - next_chunk
            next_chunk = end
            batch_index += 1
            if batch_index % max(1, args.checkpoint_every) == 0:
                vectors.flush()
                write_checkpoint(next_chunk, batch_index, False)
                print(
                    json.dumps(
                        {
                            "checkpoint": next_chunk,
                            "totalChunks": total_chunks,
                            "elapsedMs": round((time.perf_counter() - encode_started) * 1000),
                        }
                    ),
                    flush=True,
                )
            if args.stop_after_chunks and next_chunk >= args.stop_after_chunks:
                vectors.flush()
                write_checkpoint(next_chunk, batch_index, False)
                print(json.dumps({"stoppedForResumeTest": next_chunk}), flush=True)
                return
    vectors.flush()
    write_checkpoint(total_chunks, batch_index, False)
    for offset in range(0, total_chunks, 4096):
        norms = np.linalg.norm(vectors[offset:offset+4096], axis=1)
        if not np.all(np.isfinite(norms) & (np.abs(norms-1.0) <= 0.01)):
            raise ValueError(f"Invalid vector page at {offset}; rebuild in a fresh directory")
    del vectors
    encode_elapsed = time.perf_counter() - encode_started

    # Persist chunk/fact metadata only after vectors are complete and verified.
    with (out / "chunks.jsonl").open("w", encoding="utf8") as handle:
        for chunk_id in range(total_chunks):
            handle.write(
                json.dumps(
                    {
                        "chunkId": chunk_id,
                        "textSha256": hashlib.sha256(chunk_texts[chunk_id].encode()).hexdigest(),
                        "text": chunk_texts[chunk_id],
                        "facts": chunk_facts[chunk_id],
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
    with (out / "facts.jsonl").open("w", encoding="utf8") as handle:
        for row in fact_rows.values():
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    fact_versions = len(fact_rows)
    visible_facts = sum(
        1 for row in fact_rows.values() if row["owner"] != "bait-user" and row["agentId"] != "bait-agent"
    )
    disk_files = {
        name: (out / name).stat().st_size
        for name in ("vectors.npy", "chunks.jsonl", "facts.jsonl", "checkpoint.json")
        if (out / name).exists()
    }
    manifest = {
        "status": "complete",
        "synthetic": True,
        "python": platform.python_version(),
        "platform": platform.platform(),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "corpus": {"path": str(corpus_path), "sha256": corpus_sha, "records": records_count},
        "model": {"dir": str(model_dir), "dimension": dimension, "files": model_files},
        "settings": {
            "batch": args.batch,
            "workers": args.workers,
            "threads": args.threads or int(os.getenv("MYMUSE_BGE_THREADS", "2")),
            "sortByLength": bool(args.sort_by_length),
            "checkpointEvery": args.checkpoint_every,
            "maxRecords": args.max_records,
            "maxChunks": args.max_chunks,
            "chunk": "192 code points stride 160",
        },
        "counts": {
            "records": records_count,
            "factVersions": fact_versions,
            "visibleFactVersions": visible_facts,
            "chunks": total_chunks,
            "vectors": total_chunks,
            "distinctChunkTexts": len(chunk_texts),
        },
        "resources": {
            "elapsedMs": round((time.perf_counter() - started) * 1000),
            "encodeMs": round(encode_elapsed * 1000),
            "encodeChunksPerSecond": round(encoded_this_run / max(encode_elapsed, 1e-6), 2),
            "encodedThisRun": encoded_this_run,
            "resumedFromChunk": start_chunk if resumed else 0,
            "peakRssMiB": peak_rss_mib(),
            "vectorsBytes": total_chunks * dimension * 4,
            "diskBytes": disk_files,
            "diskTotalBytes": sum(disk_files.values()),
        },
    }
    atomic_write_json(manifest_path, manifest)
    write_checkpoint(total_chunks, batch_index, True)
    print(
        json.dumps(
            {
                "out": str(out),
                "counts": manifest["counts"],
                "resources": manifest["resources"],
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
