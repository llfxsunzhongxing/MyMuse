"""Optional sidecar ANN endpoint backed by a local IVF index.

Only ids supplied by the caller's authorized snapshot are searched. Missing or
corrupted indexes fail closed with 503 so the Node read path can degrade to
bounded lexical retrieval instead of silently returning partial results.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from threading import Lock
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints

from . import rank

Text = Annotated[str, StringConstraints(min_length=1, max_length=800)]
_lock = Lock()
_cache: dict[str, object] = {}


class AnnSearchRequest(BaseModel):
    query: Text
    allowed: list[str] = Field(min_length=1, max_length=200000)
    k: int = Field(default=64, ge=1, le=512)
    exact: bool = False
    nprobe: int | None = Field(default=None, ge=1, le=4096)


def _benchmarks_dir():
    return Path(__file__).resolve().parents[3] / "benchmarks" / "memory-scale-b"


def _load(index_path: str, directory: str):
    key = f"{index_path}|{os.path.getmtime(index_path)}"
    with _lock:
        if key in _cache:
            return _cache[key]
        # Keep only the latest index to bound memory.
        _cache.clear()
        if str(_benchmarks_dir()) not in sys.path:
            sys.path.insert(0, str(_benchmarks_dir()))
        from ann_backend import IvfFlat

        try:
            index = IvfFlat.load(index_path)
        except Exception as error:  # noqa: BLE001
            raise HTTPException(503, f"ANN index unavailable: {error}") from None
        ids = index.ids.tolist() if index.ids is not None else []
        active = index.active.tolist() if index.active is not None else []
        id_to_row: dict[int, int] = {}
        for row, (chunk_id, is_active) in enumerate(zip(ids, active)):
            if is_active:
                id_to_row[int(chunk_id)] = row
        import numpy as np

        from ann_backend import ExactFlat

        exact = ExactFlat(index.vectors, index.ids, index.active)
        value = {"index": index, "idToRow": id_to_row, "exact": exact, "directory": directory}
        _cache[key] = value
        return value


def ann_search(value: AnnSearchRequest):
    import numpy as np

    index_path = os.getenv("MYMUSE_ANN_INDEX")
    directory = os.getenv("MYMUSE_BGE_DIR")
    if not index_path or not directory:
        raise HTTPException(503, "ANN backend not configured")
    if not os.path.exists(index_path):
        raise HTTPException(503, "ANN index not found")
    loaded = _load(index_path, directory)
    index = loaded["index"]
    id_to_row: dict[int, int] = loaded["idToRow"]
    allowed_rows = []
    for raw in value.allowed:
        try:
            chunk_id = int(raw)
        except (TypeError, ValueError):
            continue
        row = id_to_row.get(chunk_id)
        if row is not None:
            allowed_rows.append(row)
    if not allowed_rows:
        return {"results": [], "exact": value.exact, "rows": 0, "active": len(id_to_row)}
    mask = np.zeros(len(index.ids), dtype=bool)
    mask[np.asarray(allowed_rows, dtype=np.int64)] = True
    with rank._lock:
        query = rank.encode(directory, ["为这个句子生成表示以用于检索相关文章：" + value.query])[0]
    if value.exact:
        result = loaded["exact"].search(query, k=value.k, allowed=mask)
    else:
        result = index.search(
            query,
            k=value.k,
            allowed=mask,
            nprobe=value.nprobe,
            filter_mode="filtered",
        )
    return {
        "results": [
            {"chunkId": str(int(chunk_id)), "score": round(float(score), 6)}
            for chunk_id, score in zip(result.ids, result.scores)
        ],
        "exact": value.exact,
        "rows": int(mask.sum()),
        "active": len(id_to_row),
        "fallbackExact": bool(result.fallback_exact),
        "nprobe": value.nprobe,
    }
