"""Independent bounded exact oracle over half-precision chunks, NumPy only."""
import numpy as np

K = 128


def normalize(matrix):
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    if not np.all(np.isfinite(norms)) or np.any(np.abs(norms - 1) >= .01):
        raise ValueError("Invalid norm")
    return matrix / norms


def nearest(scores, ids):
    # A stable fact-level tie break even when many documents share a chunk.
    if len(scores) > K:
        cut = np.partition(scores, -K)[-K]
        selected = np.flatnonzero(scores >= cut)
    else:
        selected = np.arange(len(scores))
    ranked = np.lexsort((-ids[selected], -scores[selected]))[:K]
    return selected[ranked]


def accumulate(query, rows, best):
    # Chunks of one authorized fact are contiguous in the primary-key scan.
    revisions = np.asarray([row[0] for row in rows], dtype=np.int32)
    matrix = np.frombuffer(b"".join(row[1][4:] for row in rows), dtype=">f2").reshape(len(rows), 512)
    # Inputs are quantized just once, like the live halfvec columns.
    # Float32 GEMM can swap ranks 10 and 11 solely because a batch has
    # different dimensions. Accumulate in float64, with a 12-decimal
    # tie policy, so the row order and BLAS tile size do not decide ties.
    vectors = normalize(matrix.astype(np.float64))
    offsets = np.r_[0, np.flatnonzero(np.diff(revisions)) + 1]
    ids = revisions[offsets]
    for start in range(0, len(query), 64):
        block = query[start:start + 64] @ vectors.T
        per_fact = np.maximum.reduceat(block, offsets, axis=1)
        np.round(per_fact, 12, out=per_fact)
        for i, scores in enumerate(per_fact, start):
            old_ids, old_scores = best[i]
            union = np.concatenate((ids, old_ids))
            values = np.concatenate((scores, old_scores))
            order = nearest(values, union)
            best[i] = union[order], values[order]
    return len(offsets)
