"""Count indistinguishable-looking records offline, without changing any ranking.

Only pinned synthetic data is accepted. Counts are lower bounds on the number
of plausible sources (exact topic and/or verbatim opening). A count of one
does not prove the user's query has a unique answer. In particular, extra
mentions in a body, a partial name or a later quote may also be relevant.
"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from prepare_cues import PRIMARY, SOURCE, TAG
from prepare_stale import require
from score_raw_pairs import counts, read, POSITIVE

BANDS = ("one", "twoToEight", "overEight")


def constraint(row):
    q = row["query"]
    group = row["category"]
    literal = re.search("「([^」]+)」", q)
    if group == "exact-id":
        return "assigned", re.search(r"[A-Z]{2}-\d{4}-\d{5}", q)[0]
    if group == "long-tail":
        return "opening", q.split("……")[0]
    if group == "similar-entity":
        return "namedOpening", q.split("同样是")[1].split("，")[0], literal[1]
    if group == "specified-date":
        return "day", q.split(" ")[0], q.split("关于")[1].split("的记录")[0]
    if group == "dependency":
        return "depends", q.split("依赖的上游")[0]
    require(group == "paraphrase", "No source count for a negative")
    if literal:
        return "opening", literal[1]
    if "尤其是" in q:
        return "namedId", q.split("尤其是")[1].rstrip("。"), q.split("把")[1].split("相关")[0]
    if "之前记过" in q:
        return "topic", q.split("之前记过")[1].split("的安排")[0]
    return "topic", q.split("关于")[1].split("的那条")[0]


def signatures(row, lengths):
    topic = row["topic"]
    yield "topic", topic
    yield "day", row["validFrom"][:10], topic
    yield "assigned", row["businessId"]
    yield "namedId", row["businessId"], topic
    if row["depends"]:
        yield "depends", topic
    for n in lengths:
        if len(row["value"]) >= n:
            yield "opening", row["value"][:n]
            yield "namedOpening", topic, row["value"][:n]


def population(folder):
    raw = (folder / ("scoped-queries-" + TAG)).read_bytes()
    require(sha256(raw).hexdigest() == PRIMARY, "Wrong primary questions")
    queries = [json.loads(s) for s in raw.splitlines()]
    criteria, required, found = {}, defaultdict(set), defaultdict(set)
    for i, q in enumerate(queries):
        if q["answerable"]:
            c = criteria[i] = constraint(q)
            required[c].add(q["allowedVersions"][0]["key"])
    lengths = {len(c[-1]) for c in required if c[0] in ("opening", "namedOpening")}
    support, h, valid = Counter(), sha256(), 0
    with (folder / ("corpus-" + TAG)).open("rb") as stream:
        for j, line in enumerate(stream, 1):
            h.update(line)
            row = json.loads(line)
            if (row["owner"], row["agentId"]) != ("scale-user", "default"):
                continue
            require(row["revision"] == 1 and row["validUntil"] is None and row["status"] == "active"
                    and not row["suspends"], "The pinned source must have one current version")
            valid += 1
            for key in signatures(row, lengths):
                if key in required:
                    support[key] += 1
                    if row["factKey"] in required[key]:
                        found[key].add(row["factKey"])
    require(h.hexdigest() == SOURCE and j == 1_001_000 and valid == 1_000_000,
            "Wrong corpus or scope")
    require(found == required and len(criteria) == 900, "One or more targets lack exact support")
    return queries, {i: support[c] for i, c in criteria.items()}


def band(n):
    require(type(n) is int and n > 0, "Missing exact source")
    return BANDS[0 if n == 1 else 1 if n <= 8 else 2]


def deterministic_limits(rows):
    """Idealized limits for a fixed list per identical input on this panel.

    A hit may target ANY allowed key, so count every key, including dependency
    alternatives. A key covering two occurrences invalidates the disjoint-set
    shortcut. Fail closed if the frozen panel ever loses this property.
    """
    covered = defaultdict(set)
    sizes = Counter()
    for q in rows:
        text = q["query"]
        allowed = {item["key"] for item in q["allowedVersions"]}
        require(q["answerable"] and allowed and not covered[text].intersection(allowed),
                "Need disjoint target sets for repeated prompts")
        covered[text].update(allowed)
        sizes[text] += 1
    counts = Counter(sizes.values())
    return dict(distinctPrompts=len(sizes), promptsWithDifferentTargets=sum(v > 1 for v in sizes.values()),
                promptSizes={str(m): counts[m] for m in sorted(counts)},
                fixedListCeiling=dict(first=len(sizes), hit=sum(min(8, m) for m in sizes.values())))


def summarize(queries, support, file):
    trial, ranks = read(file)
    require(trial["questions"] == PRIMARY and len(ranks) == len(queries) and
            all(r["category"] == q["category"] for r, q in zip(ranks, queries, strict=True)),
            "Unpaired predictions")

    def group(index):
        buckets = {}
        for b in BANDS:
            entries = [ranks[i] for i in index if band(support[i]) == b]
            buckets[b] = dict(n=len(entries), clarify=sum(r["clarify"] for r in entries),
                              **counts(entries))
        return dict(n=len(index), **deterministic_limits(queries[i] for i in index),
                    minSupport=min(support[i] for i in index),
                    maxSupport=max(support[i] for i in index), buckets=buckets)
    return dict(kind="source-multiplicity-v2", corpus=SOURCE, panel=PRIMARY,
                predictions=trial["sha256"], total=group(support),
                groups={g: group([i for i in support if queries[i]["category"] == g])
                        for g in POSITIVE})


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path)
    p.add_argument("logs", type=Path, nargs="+")
    p.add_argument("--out", type=Path)
    args = p.parse_args()
    queries, support = population(args.folder)
    rows = [summarize(queries, support, path) for path in args.logs]
    if args.out:
        with args.out.open("x", encoding="utf8") as stream:
            json.dump(rows, stream, indent=2, allow_nan=False)
            stream.write("\n")
    for result in rows:
        print(json.dumps(result["total"]))
