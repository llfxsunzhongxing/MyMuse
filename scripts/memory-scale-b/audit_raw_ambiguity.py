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

from prepare_cues import SOURCE, TAG
from prepare_stale import require
from score_raw_pairs import HASHES, POSITIVE, VIEWS, counts, read

# Hashes match the original corpus manifests and the archived capacity triplets.
FIXTURES = {
    "10k": ("capacity-10000-s20261219.jsonl",
            "c5af4acbdbaa4f69eeb8b0f4e221ab9c1c00f8fc7e05979f4ce2d6205947b3c8", 10012, 10000),
    "100kv4": ("capacity-100000-s20261225.jsonl",
               "0c46f52a75ade3c709669284a763483b3eec5f0286ee65a9efe0359c8c193633", 100100, 100000),
    "1m": (TAG, SOURCE, 1_001_000, 1_000_000),
}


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


def population(folder, size="1m"):
    tag, source, total, scoped = FIXTURES[size]
    raw = (folder / ("scoped-queries-" + tag)).read_bytes()
    require(sha256(raw).hexdigest() == HASHES[size], "Wrong primary questions")
    queries = [json.loads(s) for s in raw.splitlines()]
    criteria, required, found = {}, defaultdict(set), defaultdict(set)
    for i, q in enumerate(queries):
        if q["answerable"]:
            c = criteria[i] = constraint(q)
            required[c].add(q["allowedVersions"][0]["key"])
    lengths = {len(c[-1]) for c in required if c[0] in ("opening", "namedOpening")}
    support, h, valid, j = Counter(), sha256(), 0, 0
    with (folder / ("corpus-" + tag)).open("rb") as stream:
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
    require(h.hexdigest() == source and j == total and valid == scoped,
            "Wrong corpus or scope")
    require(found == required and len(criteria) == 900, "One or more targets lack exact support")
    return queries, {i: support[c] for i, c in criteria.items()}


def band(n):
    require(type(n) is int and n > 0, "Missing exact source")
    return BANDS[0 if n == 1 else 1 if n <= 8 else 2]


def prompt(q):
    # Do not treat the same text at a different as-of time as the same input.
    return tuple(q[k] for k in ("owner", "agentId", "validAt", "knownAt", "query"))


def target(q):
    return frozenset((v["key"], v["id"]) for v in q["allowedVersions"])


def layout_summary(layout):
    """Compute weighted fixed-list limits from an anonymized histogram.

    Equal targets count once per repeated row. Distinct sets in a question
    must be disjoint and have equal arity. One key suffices for a hit but
    both keys have to fit to cover an upstream/current pair.
    """
    prompts, mixed, distinct, first, hits, complete = 0, 0, 0, 0, 0, 0
    counts = Counter()
    for item in layout:
        arity, weights, copies = item["arity"], item["weights"], item["copies"]
        require(type(arity) is int and arity in (1,2) and type(copies) is int and 1 <= copies <= 900
                and isinstance(weights, list) and 1 <= len(weights) <= 900
                and all(type(v) is int and 1 <= v <= 900 for v in weights)
                and weights == sorted(weights, reverse=True), "Invalid prompt layout")
        prompts += copies
        mixed += (len(weights) > 1)*copies
        distinct += len(weights)*copies
        counts[sum(weights)] += copies
        first += weights[0]*copies
        hits += sum(weights[:8])*copies
        complete += sum(weights[:8//arity])*copies
    return dict(distinctPrompts=prompts, promptsWithDifferentTargets=mixed, distinctTargets=distinct,
                promptSizes={str(m): counts[m] for m in sorted(counts)},
                fixedListCeiling=dict(first=first, hit=hits), completeListCeiling=complete)


def deterministic_limits(rows):
    targets = defaultdict(Counter)
    for q in rows:
        allowed = target(q)
        require(q["answerable"] and allowed and len(allowed) == len(q["allowedVersions"]),
                "Missing or repeated target")
        targets[prompt(q)][allowed] += 1
    histogram = Counter()
    for groups in targets.values():
        arities = {len(s) for s in groups}
        keys = [key for version_set in groups for key, _ in version_set]
        require(len(arities) == 1 and len(keys) == len(set(keys)),
                "Nonidentical targets must be disjoint and have equal arity")
        histogram[(arities.pop(), tuple(sorted(groups.values(), reverse=True)))] += 1
    layout = [dict(arity=a, weights=list(w), copies=n) for (a,w), n in sorted(histogram.items())]
    return dict(layout=layout, **layout_summary(layout))


def first_occurrence(queries, ranks, index):
    # Keep the first observed rank, never the best of repeated predictions.
    seen = {}
    changed = 0
    for i in index:
        key = (prompt(queries[i]), target(queries[i]))
        r = ranks[i]
        original = seen.setdefault(key, r)
        changed += any(r[k] != original[k] for k in (*VIEWS, "clarify", "full"))
    rows = list(seen.values())
    return dict(n=len(rows), changedRepeats=changed, **counts(rows))


def summarize(queries, support, file, size="1m"):
    trial, ranks = read(file)
    require(trial["size"] == size and trial["questions"] == HASHES[size] and len(ranks) == len(queries) and
            all(r["category"] == q["category"] for r, q in zip(ranks, queries, strict=True)),
            "Unpaired predictions")

    def group(index):
        buckets = {}
        for b in BANDS:
            entries = [ranks[i] for i in index if band(support[i]) == b]
            buckets[b] = dict(n=len(entries), clarify=sum(r["clarify"] for r in entries),
                              **counts(entries))
        return dict(n=len(index), **deterministic_limits(queries[i] for i in index),
                    deduplicated=first_occurrence(queries, ranks, index),
                    minSupport=min(support[i] for i in index),
                    maxSupport=max(support[i] for i in index), buckets=buckets)
    return dict(kind="source-multiplicity-v3", corpus=FIXTURES[size][1], panel=HASHES[size],
                predictions=trial["sha256"], total=group(support),
                groups={g: group([i for i in support if queries[i]["category"] == g])
                        for g in POSITIVE})


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path)
    p.add_argument("logs", type=Path, nargs="+")
    p.add_argument("--out", type=Path)
    p.add_argument("--size", choices=tuple(FIXTURES), default="1m")
    args = p.parse_args()
    queries, support = population(args.folder, args.size)
    rows = [summarize(queries, support, path, args.size) for path in args.logs]
    if args.out:
        with args.out.open("x", encoding="utf8") as stream:
            json.dump(rows, stream, indent=2, allow_nan=False)
            stream.write("\n")
    for result in rows:
        print(json.dumps({k: result["total"][k] for k in
                          ("distinctPrompts", "distinctTargets", "fixedListCeiling", "deduplicated")}))
