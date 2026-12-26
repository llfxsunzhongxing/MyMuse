"""Explain apparent hits on ambiguous synthetic quotes and structured clues.

The capacity fixtures have one active version per fact. Count ONLY scoped facts
whose *values start* with the supplied quotation. A second such fact proves that
the opening alone cannot select a unique record. One opening does not rule out
additional matches in the middle of a document. Never modify the live scores.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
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



STRUCTURED = ("exact-id", "specified-date", "dependency")
STRUCTURED_BINS = ("one", "twoToEight", "overEight")


def clue_key(q):
    if q["category"] == "exact-id":
        match = re.fullmatch(r"请查找编号 ([A-Z]{2}-\d{4}-\d{5}) 对应的记录。", q["query"])
    elif q["category"] == "specified-date":
        match = re.fullmatch(r"(\d{4}-\d{2}-\d{2}) 当天关于(.+)的记录是什么？", q["query"])
    else:
        match = re.fullmatch(r"(.+)依赖的上游记录和当前结论分别是什么？", q["query"])
    check(match is not None, "Unexpected structured question")
    return (q["category"], *match.groups())


class StructuredClues:
    """Count explicit matches across all layers, without treating cited IDs as assigned IDs.

    For dates and dependencies use only complete components of the fact key.
    Looser body searches can yield more matches. Verify each expected root and
    edge against this single snapshot, regardless of its position in the results.
    """

    def __init__(self, rows):
        self.wanted = {i: clue_key(q) for i, q in enumerate(rows) if q["category"] in STRUCTURED}
        self.counts = dict.fromkeys(self.wanted.values(), 0)
        self.targets = defaultdict(list)
        self.matched = set()
        for i in self.wanted:
            q = rows[i]
            roots = q["allowedVersions"]
            check(len(roots) == (2 if q["category"] == "dependency" else 1),
                  "Wrong structured targets")
            self.targets[roots[0]["id"]].append((i, roots))

    def add(self, row, start):
        day = start.astimezone(timezone.utc).date().isoformat()
        keys = {("exact-id", row["businessId"])}
        for name in row["factKey"].split(":"):
            keys.add(("specified-date", day, name))
            if row["depends"]:
                keys.add(("dependency", name))
        for key in keys:
            if key in self.counts:
                self.counts[key] += 1
        for i, roots in self.targets.get(row["id"], ()):
            check(i not in self.matched and row["factKey"] == roots[0]["key"]
                  and row["revision"] == roots[0]["revision"] and self.wanted[i] in keys,
                  "Structured target mismatch")
            if len(roots) == 2:
                check(any(edge["key"] == roots[1]["key"] and edge["revision"] == roots[1]["revision"]
                          for edge in row["depends"]), "Wrong dependency version")
            self.matched.add(i)

    def results(self):
        check(len(self.matched) == len(self.wanted), "Missing structured target")
        return {i: self.counts[key] for i, key in self.wanted.items()}


def parse_quote(row):
    if row["category"] == "long-tail":
        match = re.fullmatch(r"(.{8,160}?)……这段记录最后提到什么？", row["query"])
        check(match, "Unexpected clipped note")
        return "", normalize(match[1])
    match = re.fullmatch(r"同样是(.+?)，与「(.+)」对应的那条记录是什么？", row["query"])
    check(match, "Unknown quoted question")
    return normalize(match[1]), normalize(match[2])


def openings(corpus, rows, total, at, clues=None):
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
            start = datetime.fromisoformat(row["validFrom"])
            check(row["revision"] == 1 and row["status"] == "active"
                  and row["validUntil"] is None and start <= at
                  and datetime.fromisoformat(row["knownAt"]) <= at, "Not a current fixture")
            if clues is not None:
                clues.add(row, start)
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


def outcomes(rows, issues):
    check(issues["zeroBased"] is True, "Expected zero-based issues")
    indexes = []
    for field in ("wrongFirst", "missed", "absent"):
        ids = issues[field]
        check(len(ids) == len(set(ids)) and all(type(i) is int and 0 <= i < len(rows)
              and rows[i]["answerable"] for i in ids), "Invalid issue index")
        indexes.append(set(ids))
    later, missed, absent = indexes
    check(not (later & missed) and absent <= missed, "Contradictory issues")
    return {i: "abstained" if i in absent else "unrelated" if i in missed else
            "later" if i in later else "first" for i, row in enumerate(rows) if row["answerable"]}


def buckets(rows, seen, structured):
    bins = STRUCTURED_BINS if structured else BINS
    for i, count in seen.items():
        check(count > 0 and rows[i]["answerable"], "Missing target")
        slot = 2 if structured and count > 8 else int(count > 1)
        yield i, rows[i]["category"], bins[slot]


def table(rows, seen, issues, structured=False):
    labels, bins = (STRUCTURED, STRUCTURED_BINS) if structured else (CATEGORIES, BINS)
    groups = {k:{b:dict.fromkeys(OUTCOMES, 0) for b in bins} for k in labels}
    positions = outcomes(rows, issues)
    for i, k, b in buckets(rows, seen, structured):
        groups[k][b][positions[i]] += 1
    return groups


def paired_table(rows, seen, structured, before, after):
    """Paired 4x4 counts. Preserve compensating gains and losses in the same bin."""
    a, b = outcomes(rows, before), outcomes(rows, after)
    tables = {}
    for sizes, labels, bins, is_structured in ((seen, CATEGORIES, BINS, False),
                                                (structured, STRUCTURED, STRUCTURED_BINS, True)):
        for label in labels:
            tables[label] = {k: [[0 for _ in OUTCOMES] for _ in OUTCOMES] for k in bins}
        for i, category, key in buckets(rows, sizes, is_structured):
            tables[category][key][OUTCOMES.index(a[i])][OUTCOMES.index(b[i])] += 1
    return tables


def verify_changes(before, after):
    """Check both margins against the separate audits before summarizing rank changes."""
    paired = after.get("paired")
    check(isinstance(paired, dict) and paired.get("baseline") == before["log"] != after["log"]
          and before["queryHash"] == after["queryHash"] and before["corpus"] == after["corpus"]
          and "paired" not in before, "Wrong paired rank comparison")
    tables = paired["tables"]
    check(set(tables) == set(CATEGORIES + STRUCTURED), "Missing transition group")
    for label in tables:
        section, bins = ("groups", BINS) if label in CATEGORIES else ("structured", STRUCTURED_BINS)
        check(set(tables[label]) == set(bins), "Missing transition bin")
        for key in bins:
            grid = tables[label][key]
            check(type(grid) is list and len(grid) == len(OUTCOMES) and all(
                  type(row) is list and len(row) == len(OUTCOMES) and all(
                  type(v) is int and v >= 0 for v in row) for row in grid), "Invalid rank transitions")
            for j, outcome in enumerate(OUTCOMES):
                check(sum(grid[j]) == before[section][label][key][outcome] and
                      sum(row[j] for row in grid) == after[section][label][key][outcome],
                      "Changed transition margins")


def verify(panel, run, source):
    check(panel["corpus"] == source["source"]["corpus"] and
          panel["queryHash"] == run["plain"]["queryHash"] == SOURCE[run["size"]]
          and panel["log"] == run["sourceDigests"][0] and
          panel["id"] == run["qualityRuns"][0] and set(panel["groups"]) == set(CATEGORIES),
          "Wrong opening source")
    check(set(panel["structured"]) == set(STRUCTURED), "Missing explicit clues")
    counts = []
    for key in CATEGORIES + STRUCTURED:
        section, bins = ("groups", BINS) if key in CATEGORIES else ("structured", STRUCTURED_BINS)
        g = panel[section][key]
        check(set(g) == set(bins), "Missing ambiguity group")
        total = Counter()
        for b in bins:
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
    clues = StructuredClues(rows)
    seen, digest = openings(corpus, rows, SIZES[size], min(times), clues)
    structured = clues.results()
    panels = []
    original = one(measurements[0][0], 'issues')
    for items, sha in measurements:
        _, report = suite(items, size, False)
        check(report["queryHash"] == source, "Wrong suite")
        panels.append(dict(corpus=digest, queryHash=source, log=sha,
                           groups=table(rows, seen, one(items, "issues")),
                           structured=table(rows, structured, one(items, "issues"), True)))
        if len(panels) > 1:
            grid = paired_table(rows, seen, structured, original, one(items, "issues"))
            panels[-1]["paired"] = dict(baseline=panels[0]["log"], tables=grid)
            verify_changes(panels[0], panels[-1])
    return panels


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("questions", type=Path)
    parser.add_argument("logs", type=Path, nargs="+")
    options = parser.parse_args()
    print(json.dumps(compare(options.corpus, options.questions, options.logs), allow_nan=False))
