"""Recompute the restart counters from six private logs without loading the page cache."""
import argparse
import json
from pathlib import Path

from score_capacity import check, log, numbers
from verify_followup import pages, read_current

CLIENTS = ("cut", "resume", "pair0", "pair1", "contrast", "external")


def positions(row, field, n):
    ids = row[field]
    check(len(ids) == len(set(ids)) and all(type(i) is int and 0 <= i < n for i in ids),
          "Repeated or out of range position")
    return len(ids)


def summarize_phase(row, live):
    check(row["concurrency"] == 1, "Unexpected concurrency")
    n = row["n"]
    out = numbers(row, ("n","hit","used","vector","p50","p95","max","elapsed","pages",
                        "encoded","nodePeakMB"))
    if live:
        missing = positions(row, "missingExpansion", n)
        check(missing == n - row["used"], "Missing expansion positions")
        out.update(attempts=row["providerAttempts"], unavailable=missing,
                   expandWait=numbers(row["stages"]["expand"], ("n","sum","p95","max")))
    else:
        check("providerAttempts" not in row and "missingExpansion" not in row,
              "Provider fields on a local-only control")
    if row["name"] == "semantic":
        ranks, distractors = row["ranks"], row["distractors"]
        check(len(ranks) == len(distractors) == n and
              all(type(k) is int and 0 <= k <= 8 for k in ranks+distractors), "Invalid ranks")
        ahead = sum(1 for a,b in zip(ranks, distractors, strict=True) if b and (not a or b < a))
        check(row["top1"] == ranks.count(1) and row["hit"] == n - ranks.count(0)
              and row["wrongFirst"] == ahead, "Inconsistent ranking totals")
        out.update(top1=row["top1"], distractorAhead=ahead, uncertainPair=positions(row,"clarify",n))
    return out


def report(folder, label):
    rows, sha = log(folder / (label + ".log"))
    meta = rows[0]
    live = label in ("external", "contrast")
    check(meta["count"] == 100000 and meta["baits"] == 100 and
          meta["expanded"] is True and meta["live"] is live and
          meta["backend"] == "PGlite BGE page cache" and
          not any(meta[k] for k in ("holdout","novel","blind","unseen","extended","deltaOnly"))
          and meta["contrast"] is (label == "contrast") and meta["external"] is (label == "external"),
          "Different workload")
    result = dict(sha256=sha, corpus=meta["digest"], loadMs=meta["loadMs"], live=live)
    if label == "cut":
        check(len(rows) == 2 and set(rows[1]["cut"]) == {"threshold","acknowledged"},
              "Missing interruption marker")
        return {**result, **rows[1]["cut"]}
    check(not any("degraded" in r for r in rows), "Unreported degradation")
    phases = [r for r in rows if "name" in r]
    check([r["name"] for r in phases] == ["initial","semantic"], "Unexpected phases")
    for row in phases:
        result[row["name"]] = summarize_phase(row, live)
    recoveries = [r["recovery"] for r in rows if "recovery" in r]
    check(len(recoveries) <= 1, "Repeated recovery")
    if recoveries:
        check(set(recoveries[0]) == {"status","pages","elapsedMs"}, "Unknown recovery fields")
    result["recovery"] = recoveries[0] if recoveries else None
    return result


def collect(logs):
    return {k:report(logs, k) for k in CLIENTS}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", type=Path)
    parser.add_argument("published", type=Path)
    args = parser.parse_args()
    data = read_current(args.published, "pages.json")
    check(collect(args.logs) == data["runs"], "Private logs and released counters disagree")
    candidate = read_current(args.published, "retrieval.json")["candidate"]
    print(json.dumps(pages(data, candidate)))


if __name__ == "__main__":
    main()
