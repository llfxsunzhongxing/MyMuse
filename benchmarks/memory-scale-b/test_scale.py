"""Synthetic regressions for temporal filters, page integrity and retrieval scoring."""
import hashlib
from pathlib import Path

import numpy as np
import pytest

from ann_benchmark import fact_ranking_from_chunks
from capacity_sweep import topk
from compact_index import validate
from exact_reference import resolve_facts, structured_candidates, scope_facts


def test_stale_key_does_not_retract_every_first_revision():
    facts = [{"key": k, "revision": 1, "status": "active"} for k in ("old", "other", "plan")]
    facts[2]["depends"] = [{"key": "old", "revision": 1}]
    resolve_facts(facts, stale={("old", 1)})
    assert facts[0]["blocked"] and not facts[1]["blocked"] and facts[2]["blocked"]


def test_backdated_change_respects_observation_time():
    def day(n):
        return f"2026-01-{n:02}T00:00:00.000Z"

    old = {"factKey": "任务", "revision": 1, "status": "active", "validFrom": day(1),
           "knownAt": day(1), "layer": "fact", "id": "first", "value": "旧版本"}
    new = {**old, "revision": 2, "knownAt": day(6), "validFrom": day(2),
           "value": "新版本", "id": "second"}
    data = {("alice", "home"): [old, new]}
    assert scope_facts(data, "alice", "home", day(3), day(4))[0]["id"] == "first"
    assert scope_facts(data, "alice", "home", day(3), day(6))[0]["id"] == "second"
    assert not scope_facts(data, "alice", "office", day(3), day(6))


def test_direct_business_lookup_survives_dense_cutoff():
    visible = [{"key": "资料", "revision": 2, "businessId": "XX-2026-12345"}]
    matches = structured_candidates("请查 XX-2026-12345", visible)
    bonus = {(k, r): score for k, r, score in matches}
    assert fact_ranking_from_chunks([], {}, extra_bonus=bonus) == [("资料", 2)]


def test_compact_page_rejects_hash_norm_and_offset_corruption(tmp_path: Path):
    path = tmp_path / "vectors.npz"
    meta = {"chunks": 2, "records": 2}
    for vectors, offsets, error in [(np.eye(2), [0, 1, 2], None),
                                   (np.zeros((2, 2)), [0, 1, 2], "norms"),
                                   (np.eye(2), [0, 0, 2], "offsets")]:
        np.savez(path, vectors=vectors.astype(np.float16), offsets=np.asarray(offsets))
        meta["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
        if error:
            with pytest.raises(ValueError, match=error):
                validate(path, meta, 2)
        else:
            validate(path, meta, 2)
        with pytest.raises(ValueError, match="hash"):
            validate(path, {**meta, "sha256": "wrong"}, 2)


def test_exact_tie_breaking():
    assert set(topk(np.array([1., 1., .1, 1.]), 2)) == {0, 1}
