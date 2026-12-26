"""Explain apparent hits on ambiguous synthetic quotes without publishing text.

The capacity fixtures have one active version per fact. Count ONLY scoped facts
whose *values start* with the supplied quotation. A second such fact proves that
the opening alone cannot select a unique record. One opening does not rule out
additional matches in the middle of a document. Never modify the live scores.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import unicodedata

from run_clarification import SOURCE
from score_capacity import SIZES, check, log, numbers, one, suite

CATEGORIES = ("long-tail", "similar-entity")
OUTCOMES = ("first", "later", "unrelated", "abstained")
BINS = ("oneOpening", "multipleOpenings")


def normalize(s):
    return " ".join(unicodedata.normalize("NFKC", s).lower().split())


def parse_quote(row):
    if row["category"] == "long-tail":
        match = re.fullmatch(r"(.{8,160}?)……这段记录最后提到什么？", row["query"])
        check(match, "Unexpected clipped note")
        return "", normalize(match[1])
    match = re.fullmatch(r"同样是(.+?)，与「(.+)」对应的那条记录是什么？", row["query"])
    check(match, "Unknown quoted question")
    return normalize(match[1]), normalize(match[2])


def openings(corpus, rows, total, at):
    scope = {(r["owner"], r["agentId"]) for r in rows}
    check(len(scope) == 1, "Mixed scopes")
    anchors = defaultdict(list)
    seen = Counter()
    target_found = set()
    for i, row in enumerate(rows):
        if row["category"] in CATEGORIES:
            topic, phrase = parse_quote(row)
            check(len(phrase) >= 8 and len(row["allowedVersions"]) == 1, "Not an opening")
            target = row["allowedVersions"][0]
            anchors[phrase[:4]].append((i, topic, phrase, target["key"], target["id"]))
    h = hashlib.sha256()
    size = 0
    with corpus.open("rb") as stream:
        for line in stream:
            h.update(line)
            row = json.loads(line)
            if (row["owner"], row["agentId"]) not in scope:
                continue
            size += 1
            check(row["revision"] == 1 and row["status"] == "active"
                  and row["validUntil"] is None and datetime.fromisoformat(row["validFrom"]) <= at
                  and datetime.fromisoformat(row["knownAt"]) <= at, "Not a current fixture")
            head = normalize(row["value"][:32])[:4]
            if head not in anchors:
                continue
            value = normalize(row["value"])
            for i, topic, needle, key, identity in anchors[head]:
                if not value.startswith(needle) or (topic and topic not in value and
                        topic not in normalize(row["factKey"])):
                    continue
                seen[i] += 1
                if key == row["factKey"] and identity == row["id"]:
                    check(i not in target_found, "Repeated reference")
                    target_found.add(i)
    check(size == total and len(target_found) == sum(map(len, anchors.values())),
          "Incomplete prompt or missing target")
    return seen, h.hexdigest()


def table(rows, seen, issues):
    check(issues["zeroBased"] is True, "Expected zero-based issues")
    indexes = []
    for field in ("wrongFirst", "missed", "absent"):
        ids = issues[field]
        check(len(ids) == len(set(ids)) and all(type(i) is int and 0 <= i < len(rows)
              and rows[i]["answerable"] for i in ids), "Invalid issue index")
        indexes.append(set(ids))
    later, missed, absent = indexes
    check(not (later & missed) and absent <= missed, "Contradictory issues")
    groups = {k:{b:dict.fromkeys(OUTCOMES, 0) for b in BINS} for k in CATEGORIES}
    for i, count in seen.items():
        key = "abstained" if i in absent else "unrelated" if i in missed else (
              "later" if i in later else "first")
        groups[rows[i]["category"]][BINS[int(count > 1)]][key] += 1
    return groups


def verify(panel, run, source):
    check(panel["corpus"] == source["source"]["corpus"] and
          panel["queryHash"] == run["plain"]["queryHash"] == SOURCE[run["size"]]
          and panel["log"] == run["sourceDigests"][0] and
          panel["id"] == run["qualityRuns"][0] and set(panel["groups"]) == set(CATEGORIES),
          "Wrong opening source")
    counts = []
    for key in CATEGORIES:
        g = panel["groups"][key]
        check(set(g) == set(BINS), "Missing quote group")
        total = Counter()
        for b in BINS:
            check(set(g[b]) == set(OUTCOMES), "Unexpected quote outcome")
            bucket = numbers(g[b], OUTCOMES)
            counts.append(sum(bucket.values()))
            total.update(bucket)
        ref = run["plain"]["groups"][key]
        check(sum(total.values()) == ref["answerable"] == 150 and total["first"] == ref["first"]
              and total["later"] + total["first"] == ref["hit"]
              and total["abstained"] == ref["abstainedPositive"], "Inconsistent quote outcomes")
    return counts


def compare(corpus, questions, logs):
    raw = questions.read_bytes()
    source = hashlib.sha256(raw).hexdigest()
    rows = [json.loads(line) for line in raw.splitlines()]
    measurements = [log(p) for p in logs]
    times = [datetime.fromisoformat(one(x, "start")["at"]) for x, _ in measurements]
    size = one(measurements[0][0], "start")["size"]
    check(len(rows) == 1200 and SOURCE[size] == source, "Unrecognized capacity questions")
    seen, digest = openings(corpus, rows, SIZES[size], min(times))
    panels = []
    for items, sha in measurements:
        _, report = suite(items, size, False)
        check(report["queryHash"] == source, "Wrong suite")
        panels.append(dict(corpus=digest, queryHash=source, log=sha,
                           groups=table(rows, seen, one(items, "issues"))))
    return panels


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("questions", type=Path)
    parser.add_argument("logs", type=Path, nargs="+")
    options = parser.parse_args()
    print(json.dumps(compare(options.corpus, options.questions, options.logs), allow_nan=False))
