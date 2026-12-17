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
