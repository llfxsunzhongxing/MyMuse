"""Bounded-memory, resumable capacity build for synthetic JSONL corpora."""
import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from audit_index import audit, require
from build_index import atomic_write_json, file_sha256


def split(source, root, size):
    with source.open("rb") as stream:
        i = 0
        while True:
            first = stream.readline()
            if not first:
                break
            directory = root / f"part-{i:05d}"
            directory.mkdir(exist_ok=True)
            path = directory / "source.jsonl"
            tmp = directory / "source.partial"
            count = 1
            with tmp.open("wb") as out:
                out.write(first)
                for _ in range(size - 1):
                    line = stream.readline()
                    if not line:
                        break
                    out.write(line)
                    count += 1
            if path.exists():
                require(file_sha256(tmp) == file_sha256(path), "Shard changed")
                tmp.unlink()
            else:
                os.replace(tmp, path)
            yield path, count
            i += 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--model", type=Path, default=os.getenv("MYMUSE_BGE_DIR"))
    parser.add_argument("--size", type=int, default=50000)
    parser.add_argument("--batch", type=int, default=96)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--reserve-gib", type=float, default=12)
    parser.add_argument("--limit-parts", type=int, default=0)
    args = parser.parse_args()
    require(min(args.size, args.batch, args.threads) > 0 and args.model, "Invalid settings")
    require(args.reserve_gib >= 0 and args.limit_parts >= 0, "Invalid resource limits")
    args.out.mkdir(exist_ok=True, parents=True)
    source_hash = file_sha256(args.corpus)
    identity = {"sha256": source_hash, "size": args.size, "batch": args.batch,
                "model": {name: file_sha256(args.model / name)
                          for name in ("model_quantized.onnx", "tokenizer.json")}}
    marker = args.out / "identity.json"
    if marker.exists():
        require(json.loads(marker.read_text()) == identity, "Incompatible build directory")
    else:
        require(not any(args.out.iterdir()), "Choose an empty directory")
        atomic_write_json(marker, identity)
    summary = {"source": source_hash, "parts": [], "records": 0, "vectors": 0, "done": False}
    progress = args.out / "shards.json"
    atomic_write_json(progress, summary)
    for path, count in split(args.corpus, args.out, args.size):
        index = path.parent / "index"
        if not (index / "manifest.json").exists() or not json.loads(
                (index / "checkpoint.json").read_text()).get("done"):
            require(shutil.disk_usage(args.out).free > args.reserve_gib * 2**30
                    + path.stat().st_size * 10, "Insufficient disk reserve")
            subprocess.run([sys.executable, "-B", str(Path(__file__).with_name("build_index.py")),
                            "--corpus", str(path), "--out", str(index),
                            "--model-dir", str(args.model), "--sort-by-length", "--resume",
                            "--batch", str(args.batch), "--threads", str(args.threads),
                            "--checkpoint-every", "8"], check=True)
        verified = audit(index, path, args.model)
        require(verified["facts"] == count, "Incomplete partition")
        summary["parts"].append({"name": path.parent.name, **verified})
        summary["records"] += count
        summary["vectors"] += verified["chunks"]
        atomic_write_json(progress, summary)
        print(json.dumps({"verified": path.parent.name, "records": summary["records"]}), flush=True)
        if len(summary["parts"]) == args.limit_parts:
            return
    require(summary["records"] and file_sha256(args.corpus) == source_hash, "Unstable input")
    summary["done"] = True
    atomic_write_json(progress, summary)


if __name__ == "__main__":
    main()
