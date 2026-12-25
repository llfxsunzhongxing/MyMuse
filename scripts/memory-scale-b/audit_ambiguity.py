"""Bound how many dependency tasks a fixed list of eight keys can satisfy.

Only for the paired, synthetic pg-quality question files. Group by what the
retriever can see, never by a label or hidden story id. No text or keys leave
this process. These are upper bounds on a deterministic *single turn*, not
performance estimates or limits on an interactive assistant.
"""
import argparse
import hashlib
import json
from collections import Counter, defaultdict
from pathlib import Path

from score_capacity import check


def group(rows):
    contexts = defaultdict(Counter)
    all_ids = set()
    for q in rows:
        context = tuple(q[k] for k in ("owner", "agentId", "validAt", "knownAt", "query"))
        versions = q["allowedVersions"]
        keys = {v["key"] for v in versions}
        check(q["answerable"] is True and len(versions) == len(keys) == 2,
              "Expected two distinct keys per dependency")
        contexts[context].update(keys)
        all_ids.update((q["owner"], q["agentId"], v["key"], v["id"]) for v in versions)
    any_hit = complete = 0
    buckets = Counter()
    for counts in contexts.values():
        n = sum(counts.values()) // 2
        top = sum(c for _, c in counts.most_common(8))
        # A row needs at least one occurrence for a hit and two for full evidence.
        # The top eight can cover both halves of the same row. Do not claim tightness.
        any_hit += min(n, top)
        complete += min(n, top // 2)
        buckets[n, top] += 1
    return dict(queries=len(rows), contexts=len(contexts), versions=len(all_ids),
                hitUpperBound=any_hit, completeUpperBound=complete,
                distribution=[dict(queries=n, topOccurrences=top, contexts=count)
                              for (n, top), count in sorted(buckets.items())])


def paired(plain, assisted):
    result = {}
    reference = None
    for name, path in (("plain", plain), ("assisted", assisted)):
        raw = path.read_bytes()
        rows = [json.loads(line) for line in raw.splitlines()]
        cases = [q for q in rows if q["category"] == "dependency"]
        check(len(rows) == 1200 and len(cases) == 150, "Incomplete set")
        labels = {q["id"]: {k: v for k, v in q.items() if k != "query"} for q in cases}
        check(len(labels) == len(cases), "Repeated task")
        check(reference is None or reference == labels, "Follow-up changed the labels")
        reference = labels
        result[name] = dict(queryHash=hashlib.sha256(raw).hexdigest(), **group(cases))
    check(result["plain"]["queryHash"] != result["assisted"]["queryHash"], "Same inputs")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plain", type=Path)
    parser.add_argument("assisted", type=Path)
    args = parser.parse_args()
    print(json.dumps(paired(args.plain, args.assisted), indent=2))
