"""Rank paired hard negatives with the configured local encoder only."""
import hashlib
import json
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services/agent_core"))
from app.rank import SearchRequest, search

source = Path(__file__).with_name("memory-retrieval.json").read_text(encoding="utf8").strip()
cases = json.loads(source)
documents = [doc for _, *pair in cases for doc in pair]
assert len(set(documents)) == len(documents) == 48
random.Random(17).shuffle(documents)
ranks = []
shortlist = []
for question, target, _ in cases:
    scores = search(SearchRequest(query=question, candidates=documents))["scores"]
    shortlist.append(sorted(documents, key=dict(zip(documents, scores)).get, reverse=True)[:8])
    ranks.append(sum(s >= scores[documents.index(target)] for s in scores))
print(json.dumps(dict(synthetic=True, sha256=hashlib.sha256(source.encode()).hexdigest(),
                      shortlist=shortlist if "--shortlist" in sys.argv else None,
                      candidates=len(documents), queries=len(cases), ranks=ranks,
                      top1=ranks.count(1), top3=sum(r <= 3 for r in ranks),
                      top8=sum(r <= 8 for r in ranks)), indent=2))
