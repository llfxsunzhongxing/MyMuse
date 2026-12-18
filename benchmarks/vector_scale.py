"""Exact authorized snapshot search, synthetic data, no external calls."""
import json
import os
import sys
import tempfile
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services/agent_core"))
from app import rank

cases = json.loads(Path("benchmarks/memory-retrieval.json").read_text(encoding="utf8"))
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "encrypted.sqlite"
    os.environ.update(MYMUSE_VECTOR_INDEX=str(path), MYMUSE_VECTOR_KEY=os.urandom(32).hex())
    runs = []
    for count in (10000, 100000):
        rows = [doc for _, *pair in cases for doc in pair]
        rows += [["签收", "例会", "账簿", "备忘", "文档"][i % 5] + str(i)
                 for i in range(len(rows), count)]
        for i in range(4):
            if i == 1:
                rank._cache.clear()
            query = cases[i][0]
            start = time.perf_counter()
            result = rank._score(rank.SearchRequest(query=query, candidates=rows))
            scores = result["scores"]
            runs.append(dict(count=count, query=i, encoded=result["encoded"],
                             rank=sum(s >= scores[i*2] for s in scores),
                             elapsedMs=round((time.perf_counter()-start)*1000),
                             bytes=path.stat().st_size))
            print(json.dumps(runs[-1]), flush=True)
    assert all(r["rank"] <= 8 and (not r["query"] or not r["encoded"]) for r in runs)
