"""Bound single-turn coverage for the dependency suite or the first-ranked key.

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


def first_rank(rows):
    """Best deterministic Top1 on an unchanged snapshot, not a measured score.

    pg-quality sends (owner, agentId, query) to suggest. Target versions,
    category, virtual times and story IDs are not visible at this interface.
    A repeated question can still have a *common* correct answer, so count
    the most frequent acceptable key, not just the distinct prompts.
    """
    by_prompt = defaultdict(list)
    for row in rows:
        keys = [v["key"] for v in row["allowedVersions"]]
        check(type(row["answerable"]) is bool and row["answerable"] == bool(keys)
              and len(set(keys)) == len(keys), "Invalid positive/negative target list")
        if keys:
            by_prompt[(row["owner"], row["agentId"], row["query"])].append(keys)
    buckets = Counter()
    for candidates in by_prompt.values():
        key_frequencies = Counter(k for keys in candidates for k in keys)
        buckets[len(candidates), max(key_frequencies.values())] += 1
    return dict(questions=sum(n * count for (n, _), count in buckets.items()),
                contexts=len(by_prompt),
                top1UpperBound=sum(best * count for (_, best), count in buckets.items()),
                distribution=[dict(repetitions=n, topFrequency=best, contexts=count)
                              for (n, best), count in sorted(buckets.items())])


def paired_first(plain, assisted):
    from score_capacity import GROUPS

    result = {}
    reference = None
    for name, path in (("plain", plain), ("assisted", assisted)):
        raw = path.read_bytes()
        rows = [json.loads(line) for line in raw.splitlines()]
        check(len(rows) == 1200 and Counter(q["category"] for q in rows) ==
              dict.fromkeys(GROUPS, 150), "Incomplete capacity groups")
        labels = {q["id"]: {k: v for k,v in q.items() if k != "query"} for q in rows}
        check(len(labels) == 1200 and (reference is None or reference == labels),
              "Repeated question or changed labels")
        reference = labels
        groups = {k: first_rank([q for q in rows if q["category"] == k]) for k in GROUPS}
        result[name] = dict(queryHash=hashlib.sha256(raw).hexdigest(),
                            groups=groups, overall=first_rank(rows))
    check(result["plain"]["queryHash"] != result["assisted"]["queryHash"], "Same inputs")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plain", type=Path)
    parser.add_argument("assisted", type=Path)
    parser.add_argument("--first", action="store_true",
                        help="Use the single first-ranked key across all answerable prompts")
    args = parser.parse_args()
    compare = paired_first if args.first else paired
    print(json.dumps(compare(args.plain, args.assisted), indent=2))
