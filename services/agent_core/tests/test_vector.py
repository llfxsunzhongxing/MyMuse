import pytest
from fastapi import HTTPException
from app import rank


def test_disabled(monkeypatch):
    monkeypatch.delenv("MYMUSE_BGE_DIR", raising=False)
    with pytest.raises(HTTPException) as exc:
        rank.search(rank.SearchRequest(query="查找", candidates=["记录"]))
    assert exc.value.status_code == 503


def test_cache_only_scores_supplied_rows(monkeypatch):
    np = pytest.importorskip("numpy")
    monkeypatch.delenv("MYMUSE_VECTOR_INDEX", raising=False)
    monkeypatch.setenv("MYMUSE_BGE_DIR", "mock")
    monkeypatch.setattr(rank, "_limit", 2)
    monkeypatch.setattr(rank, "_cache", rank.OrderedDict())

    def encode(directory, texts):
        return np.array([[0., 1.] if t == "无关" else [1., 0.] for t in texts])

    monkeypatch.setattr(rank, "encode", encode)

    def search(*rows):
        return rank._score(rank.SearchRequest(query="查找", candidates=list(rows)))

    assert search("目标", "无关", "目标") == {"scores": [1., 0., 1.], "encoded": 2}
    assert search("无关") == {"scores": [0.], "encoded": 0}
    assert search("新值")["encoded"] == 1
    assert len(rank._cache) == 2
    assert search("目标")["encoded"] == 1


def test_disk_scope_integrity_and_model_change(monkeypatch, tmp_path):
    import sqlite3
    from contextlib import closing
    from app.vector_index import fingerprint

    np = pytest.importorskip("numpy")
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "ac" * 32)
    db = tmp_path / "index.sqlite"
    weights = tmp_path / "model_quantized.onnx"
    weights.write_bytes(b"one")
    (tmp_path / "tokenizer.json").write_bytes(b"tokens")
    monkeypatch.setenv("MYMUSE_BGE_DIR", str(tmp_path))
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(db))
    monkeypatch.setattr(rank, "encode", lambda _, texts: np.ones((len(texts), 2)) / np.sqrt(2))

    def restart(*rows):
        monkeypatch.setattr(rank, "_cache", rank.OrderedDict())
        fingerprint.cache_clear()
        return rank._score(rank.SearchRequest(query="查找", candidates=list(rows)))

    monkeypatch.delenv("MYMUSE_VECTOR_KEY")
    assert restart("无密钥")["encoded"] == 1 and not db.exists()
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "ac" * 32)
    assert restart("已撤销", "保留")["encoded"] == 2
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "ad" * 32)
    assert restart("保留")["encoded"] == 1
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "ac" * 32)
    from hashlib import sha256
    assert sha256("保留".encode()).digest() not in db.read_bytes()
    assert "已撤销".encode() not in db.read_bytes()
    restored = restart("保留")
    assert restored["encoded"] == 0 and len(restored["scores"]) == 1
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE embeddings SET data=zeroblob(8)")
    assert restart("保留")["encoded"] == 1
    weights.write_bytes(b"two")
    assert restart("保留")["encoded"] == 1
    import subprocess
    import sys
    from pathlib import Path

    subprocess.run([sys.executable, str(Path(__file__).resolve().parents[3] /
                    "scripts/clear-vector-cache.py")], check=True)
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute("SELECT count(*) FROM embeddings").fetchone()[0] == 0
    assert restart("保留")["encoded"] == 1
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(tmp_path))
    assert restart("保留")["encoded"] == 1


def test_trim_keeps_newest_live_rows_across_gaps():
    import sqlite3
    from contextlib import closing
    from app.vector_index import _trim

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE embeddings(key TEXT UNIQUE)")
        _trim(db, 3)
        db.executemany("INSERT OR REPLACE INTO embeddings VALUES(?)", [(x,) for x in "abcaac"])
        _trim(db, 3)
        assert db.execute("SELECT key FROM embeddings ORDER BY rowid").fetchall() == [("b",), ("a",), ("c",)]
        db.executemany("INSERT INTO embeddings VALUES(?)", [("d",), ("e",)])
        _trim(db, 3)
        assert db.execute("SELECT key FROM embeddings ORDER BY rowid").fetchall() == [("c",), ("d",), ("e",)]
