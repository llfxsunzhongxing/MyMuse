"""Pair strictly comparable raw ranks. Alternatives are never headline hits."""
import argparse
from collections import Counter
from hashlib import sha256
import json
import re
from pathlib import Path

from prepare_stale import require

HASHES = {
    "1m": "a41890ebb6f3bf4dadad3622622e66a51cb69d19d14b52aab02e62a373f1f460",
    "100kv4": "efacb7a63e9bd2d2a6059b6e11eaddf7cbce6a05ccf81772df607bbbd31eabd3",
    "10k": "518d751e7d04d7367c17731cd06dbc42215750a08ac6a6329833d829d7c4c091"
}
POSITIVE = ("paraphrase", "exact-id", "long-tail", "similar-entity", "specified-date", "dependency")
NEGATIVE = ("no-answer", "cross-scope-bait")
VIEWS = ("direct", "strict", "choices")


def check_item(r):
    require(r["category"] in POSITIVE + NEGATIVE and
            r["positive"] is (r["category"] in POSITIVE), "Unexpected label")
    require(all(type(r[k]) is bool for k in ("abstained", "clarify", "full", "withheld"))
            and all(type(r[k]) is int and 0 <= r[k] <= 8 for k in VIEWS), "Bad rank")
    require(r["strict"] == (0 if r["clarify"] else r["direct"]), "Uncleared answer")
    require(not r["withheld"] or (r["abstained"] and r["clarify"]), "Withheld status")
    require(r["direct"] == 0 if r["abstained"] else not r["withheld"], "Abstention mismatch")
    require(r["withheld"] or r["direct"] == r["choices"], "Mixed alternative ranks")
    require(not r["full"] or r["choices"] > 0, "Evidence without an answer")
    require(r["positive"] or (not any(r[k] for k in VIEWS) and r["abstained"]
                                    and not r["withheld"]),
            "A negative was suggested")


def counts(rows):
    return {v: dict(first=sum(x[v] == 1 for x in rows), hit=sum(x[v] > 0 for x in rows))
            for v in VIEWS}


def records_from_log(raw):
    # Some Node 24 invocations merged stderr. Only accept this exact preamble.
    lines = raw.splitlines()
    if len(lines) >= 2 and re.fullmatch(
            rb"\(node:\d+\) ExperimentalWarning: Transform Types is an experimental feature and might change at any time",
            lines[0]) and lines[1] == b"(Use `node --trace-warnings ...` to show where the warning was created)":
        lines = lines[2:]
    return list(map(json.loads, lines))


def read(path):
    raw = path.read_bytes()
    records = records_from_log(raw)
    h, t = records[0], records[-1]
    require(h["stage"] == "start" and t["stage"] == "end" and
            h["size"] == t["size"] and h["n"] == t["n"] == 1200 and
            t["queryHash"] == HASHES[h["size"]] and t["suite"] == "scoped" and
            h["mode"] == "hybrid" and h["model"] == t["model"] and
            not any(v.get("stage") == "timeout" for v in records), "Not an ordinary run")
    require(sum(v.get("stage") == "start" for v in records) ==
            sum(v.get("stage") == "end" for v in records) == 1, "Log splice")
    traces = [r for r in records if r.get("stage") == "ranks"]
    require(len(traces) == 1 and traces[0]["version"] == 1, "Unknown trace")
    ranks, total, checks = traces[0]["trace"], t["total"], t["evidence"]
    require(Counter(v["category"] for v in ranks) ==
            {g: 150 for g in POSITIVE + NEGATIVE}, "Unexpected groups")
    for row in ranks:
        check_item(row)
    require(total["negative"] == 300 and total["answerable"] == 900 and
            total["negativeSuggestions"] == total["forbidden"] == checks["missingOrStale"] ==
            checks["wrongDay"] == checks["excludedAlternatives"] == 0 and
            total["completeEvidence"] == checks["complete"], "Unsafe or incomplete evidence")
    def check_counts(rows, truth):
        # The original counter only knows non-empty alternatives. The trace
        # also records an explicit clarification on a fully withheld lookup.
        score = counts(rows)
        require(all(truth[k] == val for k, val in score["direct"].items()) and
                len(rows) == truth["n"] and sum(r["abstained"] for r in rows) == truth["empty"]
                and sum(r["clarify"] for r in rows) >= truth["ambiguous"], "Different trace")
        return dict(n=len(rows), clarification=sum(r["clarify"] for r in rows),
                    fullDirect=truth["completeEvidence"], fullChoices=sum(r["full"] for r in rows),
                    **score)
    groups = {g: check_counts([r for r in ranks if r["category"] == g], t["groups"][g])
              for g in POSITIVE + NEGATIVE}
    return dict(sha256=sha256(raw).hexdigest(), model=h["model"], build=h["build"], size=h["size"],
                questions=t["queryHash"], unique=t["unique"], total=check_counts(ranks, total),
                groups=groups, checks=checks, recall=t["recall"], loss=t["loss"]), ranks


def transitions(a, b):
    out = {}
    for k in VIEWS:
        d = {}
        for metric, f in (("first", lambda v: v == 1), ("hit", lambda v: v > 0)):
            old = {i for i, x in enumerate(a) if f(x[k])}
            new = {i for i, x in enumerate(b) if f(x[k])}
            d[metric] = dict(kept=len(old & new), gained=len(new-old), lost=len(old-new))
        out[k] = d
    return out


def compare(left, right):
    l, a = read(left)
    r, b = read(right)
    def fixed(v):
        return v["model"], v["questions"], v["unique"], {
            k: x for k, x in v["build"].items() if k not in ("revision", "searchHash")}
    require(l["sha256"] != r["sha256"] and fixed(l) == fixed(r)
            and all(i["category"] == j["category"] for i, j in zip(a, b, strict=True)),
            "Expected matching distinct runs")
    return dict(baseline=l, candidate=r, delta=transitions(a, b))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("baseline", type=Path)
    p.add_argument("candidate", type=Path)
    p.add_argument("--out", type=Path)
    opts = p.parse_args()
    report = compare(opts.baseline, opts.candidate)
    if opts.out:
        with opts.out.open("x", encoding="utf8") as f:
            json.dump(report, f, indent=2, allow_nan=False)
            f.write("\n")
    print(json.dumps(report["delta"]))
