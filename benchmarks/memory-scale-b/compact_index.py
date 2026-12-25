"""Stream synthetic corpus into resumable float16 vector pages.

Rows retain JSONL positions rather than copying text. This is a separate
capacity benchmark, not an FP32 index or an authorization boundary.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import sys
import time

import numpy as np

from audit_index import require
from build_index import atomic_write_json, chunk_text, file_sha256

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/agent_core"))


def validate(page, meta, dim):
    require(file_sha256(page) == meta["sha256"], "Page hash mismatch")
    with np.load(page, allow_pickle=False) as data:
        vectors, offsets = data["vectors"], data["offsets"]
        require(vectors.dtype == np.float16 and vectors.shape == (meta["chunks"], dim),
                "Page dimension")
        require(len(offsets) == meta["records"] + 1 and offsets[0] == 0 and
                offsets[-1] == len(vectors) and np.all(np.diff(offsets) > 0), "Page offsets")
        norms = np.linalg.norm(vectors.astype(np.float32), axis=1)
        require(np.all(np.isfinite(norms) & (abs(norms - 1) < .01)), "Page norms")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--model", type=Path, default=os.getenv("MYMUSE_BGE_DIR"))
    parser.add_argument("--records", type=int, default=2048)
    parser.add_argument("--batch", type=int, default=96)
    parser.add_argument("--limit-pages", type=int, default=0)
    parser.add_argument("--reserve-gib", type=float, default=7)
    args = parser.parse_args()
    require(args.model and min(args.records, args.batch) > 0 and args.reserve_gib >= 0,
            "Bad settings")
    os.environ["MYMUSE_BGE_DIR"] = str(args.model)
    from app import rank

    start = time.monotonic()
    dim = rank._dimension(str(args.model))
    identity = {"source": file_sha256(args.corpus), "dimension": dim, "dtype": "float16",
                "chunk": "192/160-v1", "records": args.records, "batch": args.batch,
                "model": {n: file_sha256(args.model / n)
                          for n in ["model_quantized.onnx", "tokenizer.json"]}}
    args.out.mkdir(exist_ok=True, parents=True)
    checkpoint = args.out / "compact.json"
    if checkpoint.exists():
        state = json.loads(checkpoint.read_text())
        require(state["identity"] == identity, "Incompatible index")
    else:
        require(not any(args.out.iterdir()), "Use an empty directory")
        state = {"identity": identity, "pages": [], "done": False}
        atomic_write_json(checkpoint, state)
    count = 0
    with args.corpus.open("rb") as stream:
        for i, meta in enumerate(state["pages"]):
            require(meta["start"] == stream.tell() and meta["end"] > meta["start"], "Page bounds")
            validate(args.out / f"{i:06d}.npz", meta, dim)
            stream.seek(meta["end"])
            count += meta["records"]
        if state["done"]:
            require(count and not stream.read(1), "Premature completion")
            return
        while True:
            begin = stream.tell()
            texts = []
            offsets = [0]
            for _ in range(args.records):
                line = stream.readline()
                if not line:
                    break
                record = json.loads(line)
                require(record["source"] in ("合成语料 v1", "合成语料 v4", "跨作用域诱饵"), "Synthetic only")
                texts.extend(chunk_text(record["text"]))
                offsets.append(len(texts))
            if not texts:
                break
            require(shutil.disk_usage(args.out).free > args.reserve_gib * 2**30
                    + len(texts) * dim * 4, "Disk reserve")
            order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
            vectors = np.empty((len(order), dim), dtype=np.float16)
            for j in range(0, len(order), args.batch):
                ids = order[j:j+args.batch]
                vectors[ids] = rank.encode(str(args.model), [texts[k] for k in ids])
            i = len(state["pages"])
            final = args.out / f"{i:06d}.npz"
            tmp = final.with_suffix(".partial")
            with tmp.open("wb") as out:
                np.savez(out, vectors=vectors, offsets=np.asarray(offsets, dtype=np.int32))
                out.flush()
                os.fsync(out.fileno())
            meta = {"records": len(offsets)-1, "chunks": len(texts), "start": begin,
                    "end": stream.tell(), "sha256": file_sha256(tmp)}
            validate(tmp, meta, dim)
            os.replace(tmp, final)
            state["pages"].append(meta)
            atomic_write_json(checkpoint, state)
            count += meta["records"]
            print(json.dumps({"records": count, "pages": i+1, "elapsed": round(time.monotonic()-start, 2)}),
                  flush=True)
            if args.limit_pages and len(state["pages"]) >= args.limit_pages:
                return
    require(count and identity["source"] == file_sha256(args.corpus), "Unstable source")
    state["done"] = True
    atomic_write_json(checkpoint, state)


if __name__ == "__main__":
    main()
