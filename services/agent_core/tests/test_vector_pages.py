import base64
import json
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256

import pytest
from fastapi import HTTPException
from app import rank, vector_pages as pages


def page(*labels):
    payload = "x" * 32 + json.dumps(labels)
    return pages.Page(payload=payload, digest=sha256(payload.encode()).hexdigest())


def test_snapshot(monkeypatch):
    np = pytest.importorskip("numpy")
    monkeypatch.setenv("MYMUSE_BGE_DIR", "fixture")
    monkeypatch.delenv("MYMUSE_VECTOR_INDEX", raising=False)
    monkeypatch.setattr(rank, "_cache", OrderedDict())
    monkeypatch.setattr(pages, "_pages", OrderedDict())
    monkeypatch.setattr(pages, "_used", 0)
    monkeypatch.setattr(rank, "encode", lambda _, texts: np.array(
        [[1, 0] if "卫星" in t else [0, 1] for t in texts], dtype=np.float32))
    a, b = page("普通", "背景" * 285 + "卫星"), page("备注")
    query = pages.Lookup(query="卫星", pages=[b.digest, a.digest])
    assert pages.lookup(query)["missing"] == query.pages
    with ThreadPoolExecutor(max_workers=4) as pool:
        counts = list(pool.map(pages.publish, [pages.Publish(pages=[a, b])] * 8))
    assert sum(x["encoded"] > 0 for x in counts) == 1
    scores = base64.b64decode(pages.lookup(query)["scores"])
    assert np.frombuffer(scores, dtype="<f4").tolist() == [0, 0, 1]
    with pytest.raises(HTTPException):
        pages.publish(pages.Publish(pages=[pages.Page(digest=a.digest, payload=b.payload)]))
    with pytest.raises(HTTPException):
        pages.lookup(pages.Lookup(query="卫星", pages=[a.digest] * 2))
    monkeypatch.setattr(pages, "_max_bytes", 12)
    pages.publish(pages.Publish(pages=[page("新")]))
    assert pages.lookup(query)["missing"] == query.pages

def test_relative_date_preserves_original_question():
    assert list(pages._query_parts("下周修表去哪里")) == ["下周修表去哪里", "修表去哪里"]
    assert list(pages._query_parts("明天几点出发")) == ["明天几点出发"]
    assert list(pages._query_parts("周末找谁")) == ["周末找谁"]


def test_persisted_page_hits_are_not_duplicated_in_document_cache(monkeypatch, tmp_path):
    np = pytest.importorskip("numpy")
    pytest.importorskip("cryptography")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        (tmp_path / name).write_bytes(b"fixture")
    monkeypatch.setenv("MYMUSE_BGE_DIR", str(tmp_path))
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(tmp_path / "test.db"))
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "a1" * 32)
    monkeypatch.setattr(rank, "_cache", OrderedDict())
    monkeypatch.setattr(pages, "_pages", OrderedDict())
    monkeypatch.setattr(pages, "_used", 0)
    monkeypatch.setattr(rank, "encode", lambda _, texts: np.array(
        [[1, 0] if "target" in text else [0, 1] for text in texts], dtype=np.float32))
    a = page("target", "other")
    batch = pages.Publish(pages=[a])
    query = pages.Lookup(query="target", pages=[a.digest])
    assert pages.publish(batch)["encoded"] == 2
    expected = pages.lookup(query)
    assert np.frombuffer(base64.b64decode(expected["scores"]), dtype="<f4").tolist() == [1, 0]
    pages._pages.clear()
    pages._used = 0
    rank._cache.clear()
    assert pages.publish(batch)["encoded"] == 0
    assert not rank._cache
    assert pages.lookup(query) == expected
    assert pages.lookup(pages.Lookup(query="target", pages=["a" * 64])) == {"missing": ["a" * 64]}


def test_restart_reuses_only_validated_ordered_content(monkeypatch):
    np = pytest.importorskip("numpy")
    monkeypatch.setenv("MYMUSE_BGE_DIR", "fixture")
    monkeypatch.delenv("MYMUSE_VECTOR_INDEX", raising=False)
    monkeypatch.setattr(rank, "_cache", OrderedDict())
    monkeypatch.setattr(pages, "_pages", OrderedDict())
    monkeypatch.setattr(pages, "_by_content", OrderedDict())
    monkeypatch.setattr(pages, "_used", 0)
    monkeypatch.setattr(rank, "encode", lambda _, texts: np.array(
        [[1, 0] if "target" in text else [0, 1] for text in texts], dtype=np.float32))
    old = page("target", "other")
    payload = "y" * 32 + old.payload[32:]
    new = pages.Page(payload=payload, digest=sha256(payload.encode()).hexdigest())
    query = pages.Lookup(query="target", pages=[new.digest])
    pages.publish(pages.Publish(pages=[old]))
    rank._cache.clear()
    assert pages.lookup(query) == {"missing": [new.digest]}
    assert pages.publish(pages.Publish(pages=[new])) == {"encoded": 0}
    assert pages._pages["fixture", new.digest] is pages._pages["fixture", old.digest]
    assert pages.publish(pages.Publish(pages=[page("other", "target")])) == {"encoded": 2}
    pages._pages.clear()
    pages._used = 0
    rank._cache.clear()
    assert pages.publish(pages.Publish(pages=[new])) == {"encoded": 2}


def test_restart_pages_are_opt_in_authenticated_and_ordered(tmp_path, monkeypatch):
    import sqlite3
    from contextlib import closing
    from app import page_store
    np = pytest.importorskip("numpy")
    for name in ("model_quantized.onnx", "tokenizer.json"):
        (tmp_path / name).write_bytes(b"fixture")
    monkeypatch.setenv("MYMUSE_BGE_DIR", str(tmp_path))
    path = tmp_path / "pages.db"
    monkeypatch.setenv("MYMUSE_VECTOR_INDEX", str(path))
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "21" * 32)
    monkeypatch.delenv("MYMUSE_PERSIST_PAGES", raising=False)
    monkeypatch.setattr(rank, "_cache", OrderedDict())
    monkeypatch.setattr(pages, "_pages", OrderedDict())
    monkeypatch.setattr(pages, "_by_content", OrderedDict())
    monkeypatch.setattr(pages, "_used", 0)
    monkeypatch.setattr(rank, "encode", lambda _, texts: np.array(
        [[1, 0] if "secret-affirmative" in text else [0, 1] for text in texts], dtype=np.float32))

    def restart():
        pages._pages.clear()
        pages._by_content.clear()
        pages._used = 0
        rank._cache.clear()

    a = page("secret-affirmative", "second")
    b = page("third")
    batch = pages.Publish(pages=[a, b])
    query = pages.Lookup(query="secret-affirmative", pages=[b.digest, a.digest])
    pages.publish(batch)
    restart()
    assert pages.lookup(query)["missing"] == query.pages
    monkeypatch.setenv("MYMUSE_PERSIST_PAGES", "true")
    pages.publish(batch)
    restart()
    assert np.frombuffer(base64.b64decode(pages.lookup(query)["scores"]), "<f4").tolist() == [0, 1, 0]
    assert b"secret-affirmative" not in path.read_bytes()
    restart()
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "42" * 32)
    assert pages.lookup(query)["missing"] == query.pages
    monkeypatch.setenv("MYMUSE_VECTOR_KEY", "21" * 32)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("UPDATE vector_pages_v1 SET payload=zeroblob(length(payload)) WHERE rowid=1")
    assert pages.lookup(query)["missing"] == [a.digest]
    restart()
    monkeypatch.setattr(page_store, "_LIMIT", 2)
    pages.publish(batch)
    restart()
    assert pages.lookup(query)["missing"] == query.pages
