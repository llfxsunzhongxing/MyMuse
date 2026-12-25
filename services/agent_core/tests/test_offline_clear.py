"""Exercise only synthetic files owned by pytest."""
from contextlib import closing
from pathlib import Path
import runpy
import sqlite3

import pytest

clear = runpy.run_path(str(Path(__file__).resolve().parents[3] /
                           "scripts" / "clear-vector-cache.py"))["clear"]


@pytest.mark.parametrize("include", ["documents", "pages", "both"])
def test_purge_all_cache_generations(tmp_path, include):
    path = tmp_path / "cache.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        if include != "pages":
            db.execute("CREATE TABLE embeddings(model BLOB,digest BLOB,data BLOB,checksum BLOB)")
            db.execute("INSERT INTO embeddings VALUES (NULL,NULL,?,NULL)", (b"old-docs",))
        if include != "documents":
            db.execute("CREATE TABLE vector_pages_v1(id BLOB UNIQUE,payload BLOB NOT NULL)")
            db.execute("INSERT INTO vector_pages_v1 VALUES (NULL,?)", (b"old-pages",))
    clear(path)
    contents = path.read_bytes()
    assert b"old-docs" not in contents and b"old-pages" not in contents
    with closing(sqlite3.connect(path)) as db:
        for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)


@pytest.mark.parametrize("extra", ["CREATE TABLE unrelated(x BLOB)",
                                   "CREATE TABLE vector_pages_v1(id BLOB,foreign_data TEXT)",
                                   "CREATE TRIGGER danger AFTER DELETE ON embeddings BEGIN SELECT 1; END"])
def test_refuse_mixed_or_unrecognized_stores(tmp_path, extra):
    path = tmp_path / "cache.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE embeddings(model BLOB,digest BLOB,data BLOB,checksum BLOB)")
        db.execute("INSERT INTO embeddings VALUES (NULL,NULL,?,NULL)", (b"guard",))
        db.execute(extra)
    with pytest.raises(ValueError):
        clear(path)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT data FROM embeddings").fetchone() == (b"guard",)
