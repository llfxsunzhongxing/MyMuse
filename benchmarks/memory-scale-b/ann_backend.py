"""Replaceable local ANN backend for the plan-B retrieval experiments.

The module intentionally depends only on numpy so it can run on the CPU-only
verification host. It provides an exact flat baseline, a deterministic IVF-Flat
backend with incremental add/update/withdraw, permission-filtered search with a
bounded exact fallback, and checksummed save/load recovery. It never calls an
external service and never stores raw user text.
"""
from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np


def normalize_rows(matrix: np.ndarray) -> np.ndarray:
    matrix = np.asarray(matrix, dtype=np.float32)
    norms = np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-8)
    return (matrix / norms).astype(np.float32, copy=False)


@dataclass
class SearchResult:
    ids: np.ndarray
    scores: np.ndarray
    probed_lists: int = 0
    candidates: int = 0
    fallback_exact: bool = False
    latency_ms: float = 0.0


class ExactFlat:
    """Exact normalized dot-product baseline over an active mask."""

    def __init__(self, vectors: np.ndarray, ids: np.ndarray, active: np.ndarray | None = None):
        self.vectors = normalize_rows(vectors)
        self.ids = np.asarray(ids, dtype=np.int64)
        self.active = (
            np.ones(len(self.ids), dtype=bool) if active is None else np.asarray(active, dtype=bool)
        )
        if len(self.vectors) != len(self.ids) or len(self.active) != len(self.ids):
            raise ValueError("vectors, ids and active must share length")

    def search(
        self,
        query: np.ndarray,
        k: int = 10,
        allowed: np.ndarray | None = None,
        **_: object,
    ) -> SearchResult:
        started = time.perf_counter()
        q = np.asarray(query, dtype=np.float32).reshape(-1)
        mask = self.active if allowed is None else (self.active & allowed)
        rows = np.flatnonzero(mask)
        if rows.size == 0:
            return SearchResult(
                np.zeros(0, dtype=np.int64),
                np.zeros(0, dtype=np.float32),
                candidates=0,
                latency_ms=(time.perf_counter() - started) * 1000,
            )
        scores = self.vectors[rows] @ q
        take = min(max(1, k), rows.size)
        top = np.argpartition(-scores, take - 1)[:take] if rows.size > take else np.arange(rows.size)
        order = top[np.argsort(-scores[top], kind="stable")]
        return SearchResult(
            self.ids[rows[order]],
            scores[order].astype(np.float32),
            candidates=int(rows.size),
            latency_ms=(time.perf_counter() - started) * 1000,
        )


class IvfFlat:
    """Deterministic IVF-Flat index with incremental maintenance.

    Rows are append-only; updates and withdrawals deactivate the old row and
    append a new row when needed. Filtered search can either post-filter or
    filter candidates before top-k, and falls back to an exact scan over the
    allowed subset when the allowed set is small enough to scan cheaply.
    """

    def __init__(
        self,
        nlist: int = 64,
        nprobe: int = 8,
        seed: int = 20261219,
        exact_fallback_ratio: float = 0.001,
        exact_fallback_rows: int = 128,
    ):
        self.nlist = max(1, int(nlist))
        self.nprobe = max(1, int(nprobe))
        self.seed = int(seed)
        self.exact_fallback_ratio = float(exact_fallback_ratio)
        self.exact_fallback_rows = int(exact_fallback_rows)
        self.centroids: np.ndarray | None = None
        self.vectors: np.ndarray | None = None
        self.ids: np.ndarray | None = None
        self.active: np.ndarray | None = None
        self.assign: np.ndarray | None = None
        self.lists: list[np.ndarray] = []
        self.dimension = 0
        self.meta: dict[str, object] = {}

    # -- build / train -----------------------------------------------------
    def _assign_rows(self, vectors: np.ndarray) -> np.ndarray:
        assert self.centroids is not None
        out = np.empty(len(vectors), dtype=np.int32)
        block = 8192
        for start in range(0, len(vectors), block):
            part = vectors[start:start + block]
            out[start:start + len(part)] = np.argmax(part @ self.centroids.T, axis=1)
        return out

    def _train_centroids(self, vectors: np.ndarray, n_iter: int = 8) -> np.ndarray:
        rng = np.random.default_rng(self.seed)
        n = len(vectors)
        k = min(self.nlist, max(1, n))
        if n <= k:
            return vectors.copy()
        sample_size = min(n, max(k * 24, 2048))
        sample_idx = rng.choice(n, size=sample_size, replace=False)
        sample = vectors[sample_idx]
        # k-means++ style seeding with deterministic RNG.
        centers = [sample[rng.integers(sample_size)]]
        closest = 1.0 - sample @ centers[0]
        for _ in range(1, k):
            weights = np.maximum(closest, 1e-6) ** 2
            weights /= weights.sum()
            pick = int(rng.choice(sample_size, p=weights))
            centers.append(sample[pick])
            closest = np.minimum(closest, 1.0 - sample @ centers[-1])
        centroids = normalize_rows(np.stack(centers))
        for _ in range(max(1, n_iter)):
            labels = np.argmax(sample @ centroids.T, axis=1)
            updated = np.zeros_like(centroids)
            counts = np.bincount(labels, minlength=k)
            np.add.at(updated, labels, sample)
            empty = np.flatnonzero(counts == 0)
            if empty.size:
                updated[empty] = sample[rng.choice(sample_size, size=empty.size, replace=True)]
            updated[counts > 0] /= np.maximum(counts[counts > 0, None], 1)
            centroids = normalize_rows(updated)
        return centroids

    def build(self, vectors: np.ndarray, ids: np.ndarray, n_iter: int = 8) -> "IvfFlat":
        vectors = normalize_rows(vectors)
        self.dimension = int(vectors.shape[1]) if vectors.ndim == 2 else 0
        self.centroids = self._train_centroids(vectors, n_iter=n_iter) if len(vectors) else None
        self.vectors = vectors.copy()
        self.ids = np.asarray(ids, dtype=np.int64).copy()
        self.active = np.ones(len(self.ids), dtype=bool)
        self.assign = (
            self._assign_rows(self.vectors) if self.centroids is not None else np.zeros(0, dtype=np.int32)
        )
        self.lists = [
            np.flatnonzero(self.assign == i)
            for i in range(len(self.centroids) if self.centroids is not None else 0)
        ]
        self.meta = {"build": {"rows": len(self.ids), "nlist": self.nlist, "seed": self.seed}}
        return self

    # -- incremental maintenance ------------------------------------------
    def add(self, vectors: np.ndarray, ids: np.ndarray) -> int:
        vectors = normalize_rows(vectors)
        ids = np.asarray(ids, dtype=np.int64)
        if len(ids) == 0:
            return 0
        if self.vectors is None or self.centroids is None:
            self.build(vectors, ids)
            return len(ids)
        if vectors.shape[1] != self.dimension:
            raise ValueError("dimension mismatch")
        start = len(self.vectors)
        self.vectors = np.concatenate([self.vectors, vectors], axis=0)
        self.ids = np.concatenate([self.ids, ids])
        self.active = np.concatenate([self.active, np.ones(len(ids), dtype=bool)])
        new_assign = self._assign_rows(vectors)
        self.assign = np.concatenate([self.assign, new_assign])
        for list_id in range(len(self.lists)):
            fresh = np.flatnonzero(new_assign == list_id) + start
            if fresh.size:
                self.lists[list_id] = np.concatenate([self.lists[list_id], fresh])
        return len(ids)

    def update(self, vectors: np.ndarray, ids: np.ndarray) -> int:
        ids = np.asarray(ids, dtype=np.int64)
        if len(ids) == 0:
            return 0
        self.deactivate(ids)
        return self.add(vectors, ids)

    def deactivate(self, ids: np.ndarray) -> int:
        ids = np.asarray(ids, dtype=np.int64)
        if len(ids) == 0 or self.ids is None or self.active is None:
            return 0
        target = np.isin(self.ids, ids)
        changed = int(np.count_nonzero(target & self.active))
        self.active &= ~target
        return changed

    # -- search ------------------------------------------------------------
    def _exact_over_mask(self, q: np.ndarray, k: int, rows: np.ndarray, started: float) -> SearchResult:
        scores = self.vectors[rows] @ q
        take = min(max(1, k), rows.size)
        top = np.argpartition(-scores, take - 1)[:take] if rows.size > take else np.arange(rows.size)
        order = top[np.argsort(-scores[top], kind="stable")]
        return SearchResult(
            self.ids[rows[order]],
            scores[order].astype(np.float32),
            candidates=int(rows.size),
            fallback_exact=True,
            latency_ms=(time.perf_counter() - started) * 1000,
        )

    def search(
        self,
        query: np.ndarray,
        k: int = 10,
        allowed: np.ndarray | None = None,
        nprobe: int | None = None,
        filter_mode: str = "filtered",
    ) -> SearchResult:
        started = time.perf_counter()
        if self.vectors is None or self.centroids is None or self.ids is None or self.active is None:
            raise RuntimeError("index not built")
        q = np.asarray(query, dtype=np.float32).reshape(-1)
        probe = min(len(self.centroids), max(1, int(nprobe or self.nprobe)))
        base_mask = self.active if allowed is None else (self.active & allowed)
        allowed_count = np.count_nonzero(base_mask)
        if allowed_count == 0:
            return SearchResult(
                np.zeros(0, dtype=np.int64),
                np.zeros(0, dtype=np.float32),
                latency_ms=(time.perf_counter() - started) * 1000,
            )
        # Bounded exact fallback: a small authorized subset is cheaper and safer
        # to scan exactly than to post-filter a large ANN candidate set.
        if (
            allowed is not None
            and (
                allowed_count <= self.exact_fallback_rows
                or allowed_count <= self.exact_fallback_ratio * len(self.ids)
            )
        ):
            return self._exact_over_mask(q, k, np.flatnonzero(base_mask), started)

        centroid_scores = self.centroids @ q
        probe_lists = np.argsort(-centroid_scores, kind="stable")[:probe]
        parts: list[np.ndarray] = []
        for list_id in probe_lists:
            rows = self.lists[int(list_id)]
            if rows.size:
                rows = rows[self.active[rows]]
                if filter_mode != "post":
                    rows = rows[base_mask[rows]]
                if rows.size:
                    parts.append(rows)
        if not parts:
            return SearchResult(
                np.zeros(0, dtype=np.int64),
                np.zeros(0, dtype=np.float32),
                probed_lists=int(probe),
                candidates=0,
                latency_ms=(time.perf_counter() - started) * 1000,
            )
        rows = np.concatenate(parts)
        # Bound scratch space even when probing hundreds of thousands of rows.
        scores = np.empty(rows.size, dtype=np.float32)
        for begin in range(0, rows.size, 2048):
            block = self.vectors[rows[begin:begin + 2048]].astype(np.float32, copy=False)
            scores[begin:begin + 2048] = np.einsum("ij,j->i", block, q)
        if filter_mode == "post":
            take = min(max(1, k), rows.size)
            top = np.argpartition(-scores, take - 1)[:take] if rows.size > take else np.arange(rows.size)
            order = top[np.argsort(-scores[top], kind="stable")]
            keep = order[base_mask[rows[order]]][:k]
            return SearchResult(
                self.ids[rows[keep]],
                scores[keep].astype(np.float32),
                probed_lists=int(probe),
                candidates=int(rows.size),
                latency_ms=(time.perf_counter() - started) * 1000,
            )
        # "filtered": permission mask is applied before top-k selection.
        take = min(max(1, k), rows.size)
        top = np.argpartition(-scores, take - 1)[:take] if rows.size > take else np.arange(rows.size)
        order = top[np.argsort(-scores[top], kind="stable")]
        return SearchResult(
            self.ids[rows[order]],
            scores[order].astype(np.float32),
            probed_lists=int(probe),
            candidates=int(rows.size),
            latency_ms=(time.perf_counter() - started) * 1000,
        )

    # -- persistence -------------------------------------------------------
    def _checksum(self) -> str:
        digest = hashlib.sha256()
        for name in ("centroids", "vectors", "ids", "active", "assign"):
            array = getattr(self, name)
            if array is None:
                continue
            digest.update(name.encode())
            digest.update(np.ascontiguousarray(array).tobytes())
        return digest.hexdigest()

    def save(self, path: str | Path) -> dict[str, object]:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        assert self.centroids is not None and self.vectors is not None
        checksum = self._checksum()
        meta = {
            "nlist": self.nlist,
            "nprobe": self.nprobe,
            "seed": self.seed,
            "dimension": self.dimension,
            "exact_fallback_ratio": self.exact_fallback_ratio,
            "exact_fallback_rows": self.exact_fallback_rows,
            "checksum": checksum,
            "rows": int(len(self.ids)),
            "active": int(self.active.sum()),
            "meta": self.meta,
        }
        np.savez(
            path,
            centroids=self.centroids,
            vectors=self.vectors,
            ids=self.ids,
            active=self.active,
            assign=self.assign,
            meta=np.asarray(json.dumps(meta, ensure_ascii=False)),
        )
        return meta

    @classmethod
    def load(cls, path: str | Path) -> "IvfFlat":
        path = Path(path)
        with np.load(path, allow_pickle=False) as data:
            meta = json.loads(str(data["meta"].item()))
            index = cls(
                nlist=meta["nlist"],
                nprobe=meta["nprobe"],
                seed=meta["seed"],
                exact_fallback_ratio=meta["exact_fallback_ratio"],
                exact_fallback_rows=meta["exact_fallback_rows"],
            )
            index.centroids = np.asarray(data["centroids"], dtype=np.float32)
            index.vectors = np.asarray(data["vectors"], dtype=np.float32)
            index.ids = np.asarray(data["ids"], dtype=np.int64)
            index.active = np.asarray(data["active"], dtype=bool)
            index.assign = np.asarray(data["assign"], dtype=np.int32)
            index.dimension = int(meta["dimension"])
            index.meta = meta.get("meta", {})
        if index._checksum() != meta.get("checksum"):
            raise ValueError("IVF index checksum mismatch; refusing to serve corrupted index")
        index.lists = [np.flatnonzero(index.assign == i) for i in range(len(index.centroids))]
        return index


def recall_at_k(exact_ids: np.ndarray, candidate_ids: np.ndarray, k: int = 10) -> float:
    exact = list(dict.fromkeys(int(item) for item in exact_ids[:k]))
    candidate = {int(item) for item in candidate_ids[:k]}
    denominator = min(k, len(exact))
    if denominator == 0:
        return 1.0
    hits = sum(1 for item in exact if item in candidate)
    return hits / denominator
