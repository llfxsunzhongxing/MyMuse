"""Run from repository root with MYMUSE_BGE_DIR set; one fresh CPU process per probe."""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def probe(mode):
    from app.rank import SearchRequest, _score

    rows = ["旧房租约下周到期"] + [f"安排第{i}批出库前复核" for i in range(4999)]
    if mode == "changed":
        rows[0] = "下周改为健身"
    started = time.perf_counter()
    result = _score(SearchRequest(query="公寓何时续租", candidates=rows))
    print(json.dumps(dict(mode=mode, encoded=result["encoded"],
                          elapsedMs=round((time.perf_counter() - started) * 1000),
                          top=max(range(len(rows)), key=result["scores"].__getitem__),
                          first=result["scores"][0])))


if __name__ == "__main__":
    if len(sys.argv) == 2:
        probe(sys.argv[1])
    else:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "vectors.sqlite"
            env = dict(os.environ, MYMUSE_VECTOR_INDEX=str(path), MYMUSE_VECTOR_KEY=os.urandom(32).hex(),
                       PYTHONPATH=os.pathsep.join(["services/agent_core", os.getenv("PYTHONPATH", "")]))
            runs = [json.loads(subprocess.check_output([sys.executable, __file__, mode], env=env))
                    for mode in ("cold", "restart", "changed")]
            a, b, c = runs
            passed = ([r["encoded"] for r in runs] == [5000, 0, 1]
                      and a["top"] == b["top"] == 0 and abs(a["first"] - b["first"]) < 1e-5
                      and c["first"] < b["first"])
            print(json.dumps(dict(synthetic=True, documents=5000, runs=runs,
                                  bytes=path.stat().st_size, passed=passed), indent=2))
            sys.exit(int(not passed))
