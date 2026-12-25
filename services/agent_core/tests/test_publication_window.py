"""Restart-cache lifetime and opt-in tests. Use temporary databases only."""
import sqlite3
from contextlib import closing

import numpy as np

from app import vector_index


def test_persistent_pages_share_wal_without_retaining_raw_vectors(monkeypatch, tmp_path):
    path = tmp_path / "index.db"
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(path))
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "23" * 32)
    monkeypatch.setenv("MYMUSE_PERSIST_PAGES", "true")
    monkeypatch.setattr(vector_index, "fingerprint", lambda _: b"m" * 32)
    key = ("test", b"a" * 32)
    data = {key: np.array([0.3, 0.5, 0.45, -0.1], dtype="<f4")}
    with vector_index.index_lifetime():
        vector_index.exchange(path, "test", [key], data, 4, write=True)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
            vector_index.configure_cache(db)
            assert db.execute("PRAGMA synchronous").fetchone() == (1,)
            assert db.execute("PRAGMA secure_delete").fetchone() == (1,)
        assert (tmp_path / "index.db-wal").exists()
    assert not (tmp_path / "index.db-wal").exists()
    assert data[key].tobytes() not in path.read_bytes()
    result = {}
    vector_index.exchange(path, "test", [key], result, 4)
    np.testing.assert_array_equal(result[key], data[key])


def test_restart_cache_off_or_unavailable_keeps_service_available(monkeypatch, tmp_path):
    path = tmp_path / "test.db"
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(path))
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "23" * 32)
    monkeypatch.delenv("MYMUSE_PERSIST_PAGES", raising=False)
    with vector_index.index_lifetime():
        assert not path.exists()
    monkeypatch.setenv("MYMUSE_PERSIST_PAGES", "true")
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(tmp_path / "missing" / "index.db"))
    with vector_index.index_lifetime():
        assert not (tmp_path / "missing").exists()
