"""Recheck the million-row diagnostic and a separate unretried HTTP window.

This intentionally has no assisted panel, global pass flag or capacity verdict.
"""
import argparse
import json
from pathlib import Path

from score_capacity import BGE, LIMITS, check, http, log, suite, timeout_ledger
from verify_aggregates import http_gates, quality_gates


def diagnostic(quality_path, http_path):
    rows, quality_source = log(quality_path)
    samples, http_source = log(http_path)
    build, plain = suite(rows, "1m", False, diagnostic=True)
    check([r["count"] for r in rows if "count" in r and "stage" not in r]
          == list(range(100, 1201, 100)), "Missing diagnostic progress")
    retries = timeout_ledger(rows)
    meta, timing = http(samples, "1m", plain["queryHash"])
    check(build == meta and quality_source != http_source, "Mixed measurements")
    return dict(kind="hybrid-diagnostic", size="1m", build=build, bge=BGE,
                sourceDigests=[quality_source, http_source], plain=plain, http=timing,
                retries=retries, attempts=1200 + sum(retries.values()),
                httpGates=http_gates(timing),
                qualityChecks=quality_gates(plain, "plain", LIMITS[1_000_000]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("quality_path", type=Path)
    parser.add_argument("http_path", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = diagnostic(args.quality_path, args.http_path)
    with args.out.open("x", encoding="utf8") as stream:
        json.dump(result, stream, ensure_ascii=False, allow_nan=False, indent=2)
        stream.write("\n")
    print(json.dumps({k: result[k] for k in ("kind", "attempts", "retries", "httpGates",
                                            "qualityChecks")}))
