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
    return parser.parse_args()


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


def read_jsonl(path: Path, limit: int = 0):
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


def atomic_write_json(path: Path, payload: dict):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf8")
    os.replace(tmp, path)


def main():
    args = parse_args()
    if not args.model_dir:
        raise SystemExit("Set --model-dir or MYMUSE_BGE_DIR")
    os.environ["MYMUSE_BGE_DIR"] = args.model_dir
    from app import rank

    started = time.perf_counter()
    corpus_path = Path(args.corpus)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    corpus_sha = file_sha256(corpus_path)
    records = read_jsonl(corpus_path, args.max_records)
    if not records:
        raise SystemExit("Corpus is empty")

    # Map unique chunk texts to ids and records to fact versions.
    chunk_ids: dict[str, int] = {}
    chunk_texts: list[str] = []
    chunk_facts: list[list[dict]] = []
    fact_rows: dict[tuple, dict] = {}
    record_chunks: list[tuple[dict, list[int]]] = []
    for record in records:
        text = record.get("text") or " ".join(
            part for part in [record["factKey"], record["value"], record.get("nextStep")] if part
        )
        fact_key = (record["owner"], record["agentId"], record["factKey"], record["revision"])
        ids = []
        for chunk_no, chunk in enumerate(chunk_text(text)):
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
        record_chunks.append((record, ids))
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
        ):
            start_chunk = int(checkpoint["nextChunk"])
            completed_batches = int(checkpoint.get("completedBatches", 0))
            resumed = True
            print(
                json.dumps({"resume": True, "nextChunk": start_chunk, "totalChunks": total_chunks}),
                flush=True,
            )
        else:
            print(json.dumps({"resume": False, "reason": "checkpoint mismatch"}), flush=True)
    if not resumed:
        if vector_path.exists():
            vector_path.unlink()
        checkpoint_path.unlink(missing_ok=True)
        manifest_path.unlink(missing_ok=True)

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
            write_checkpoint(next_chunk, batch_index, next_chunk >= total_chunks)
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
    del vectors
    write_checkpoint(total_chunks, batch_index, True)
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
        "corpus": {"path": str(corpus_path), "sha256": corpus_sha, "records": len(records)},
        "model": {"dir": str(model_dir), "dimension": dimension, "files": model_files},
        "settings": {
            "batch": args.batch,
            "checkpointEvery": args.checkpoint_every,
            "maxRecords": args.max_records,
            "maxChunks": args.max_chunks,
            "chunk": "192 code points stride 160",
        },
        "counts": {
            "records": len(records),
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
