"""Tiny synthetic fixture, no downloaded model or personal records required."""
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import numpy as np
import pytest
from fastapi.testclient import TestClient

from disk_http import AS_OF, DIM, ROW, SCOPE, DiskSnapshot, file_sha256, make_app


@pytest.fixture
def store(tmp_path, monkeypatch):
    root = tmp_path / "index"
    root.mkdir()
    model = {}
    for name in ("tokenizer.json", "model_quantized.onnx", "source"):
        path = tmp_path / name
        path.write_bytes(b"fixture")
        model[name] = file_sha256(path)
    with closing(sqlite3.connect(root / "facts.db")) as db:
        db.executescript("""
        CREATE TABLE facts(id INTEGER PRIMARY KEY, key TEXT UNIQUE);
        CREATE TABLE dependency(child INTEGER, parent TEXT);
        INSERT INTO facts VALUES (1,'root'),(2,'child'),(3,'leaf'),(4,'safe');
        INSERT INTO dependency VALUES (2,'root'),(3,'child');
        """)
    vector = np.eye(1, DIM, dtype="<f4")
    np.save(root / "centers.npy", vector)
    rows = np.zeros(5, dtype=ROW)
    rows["id"] = [1, 1, 2, 3, 4]
    rows["vector"] = vector
    rows.tofile(root / "000.ivf")
    metadata = dict(scope=SCOPE, at=AS_OF, facts=4, chunks=5, counts=[5],
                    source=model.pop("source"), model=model,
                    sha256={p.name: file_sha256(p) for p in root.iterdir()})
    (root / "published.json").write_text(json.dumps(metadata), encoding="utf8")
    monkeypatch.setattr(DiskSnapshot, "encode", lambda *_: vector[0])
    return lambda: DiskSnapshot(root, tmp_path / "source", tmp_path, tmp_path / "delta.db")


def client(store):
    return TestClient(make_app(store(), "fixture"), headers={"Authorization": "Bearer fixture"})


def test_cascade_and_concurrent_compare_and_swap(store):
    def submit(_):
        with client(store) as c:
            return c.post("/change", json={"key": "root", "expected": 0}).status_code
    with client(store) as c:
        assert c.post("/search", json={"query": "abc"}, headers={"Authorization": ""}).status_code == 403
        assert c.post("/search", json={"query": "abc", "owner": "x"}).status_code == 422
        assert len(c.post("/search", json={"query": "abc"}).json()["results"]) == 4
        assert c.post("/change", json={"key": "leaf", "replacement": "x", "expected": 0}).status_code == 409
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(submit, range(2))) == [200, 409]
    with client(store) as c:
        assert c.post("/search", json={"query": "abc"}).json() == {
            "generation": 1, "results": [{"key": "safe", "id": 4, "change": 0}]}


@pytest.mark.parametrize("damage", ["block", "identity", "bytes", "missing"])
def test_fail_closed(store, damage):
    s = store()
    with client(store) as c:
        if damage == "block":
            (s.folder / "000.ivf").write_bytes(b"")
        elif damage == "missing":
            s.delta.unlink()
        else:
            with closing(s.connect()) as db, db:
                if damage == "identity":
                    db.execute("UPDATE generation SET identity='other'")
                else:
                    db.execute("UPDATE generation SET rev=1")
                    db.execute("INSERT INTO delta VALUES(1,x'ff',1)")
        assert c.post("/search", json={"query": "abc"}).status_code == 503
