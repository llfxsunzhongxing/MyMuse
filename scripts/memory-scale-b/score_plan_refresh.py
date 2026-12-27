"""Check whether changes to background plans and watermark initialization affected any frozen raw rank.

Compares per-question positions, abstentions, completeness and clarification.
No questions, document IDs or single-request timings are published.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_actions import PERSONAL_SEARCH
from score_capacity import BGE, check, digest, log, numbers, suite
from score_raw_pairs import HASHES, read
from verify_batches import memory
from verify_million import ledger, read_json

SIZES = ("10k", "100kv4", "1m")
AFTER = "94b49a290e33bf9e6fbb8715bea9970f611f020365b1cd931cf4070bfccb3244"
FORMAT = "mymuse.raw-background-plan-replay.v1"
SMALL_FORMAT = "mymuse.small-background-plan-replay.v1"
LOOKUP_FORMAT = "mymuse.small-lookup-replay.v1"
FINAL_SEARCH = "a1439d9f60f3b338bad02021faebf4cbd4be5c32b9ab939777414a5d0df06159"
FIELDS = ("category", "positive", "direct", "strict", "choices", "clarify",
          "abstained", "withheld", "full")


def positions(rows):
    check(len(rows) == 1200, "Incomplete rank list")
    return [tuple(r[k] for k in FIELDS) for r in rows]


def stamp(values):
    return sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def compare(left, right, size):
    prior, raw = read(left)
    newer, result = read(right)
    rows, source = log(right)
    _, stats = suite(rows, size, False)
    check(prior["size"] == newer["size"] == size and prior["model"] == newer["model"] == BGE
          and newer["sha256"] == source and prior["unique"] == newer["unique"],
          "Wrong scale or model")
    a, b = positions(raw), positions(result)
    check(all(x[:2] == y[:2] for x, y in zip(a, b, strict=True)), "Different strata")
    return dict(before=prior["sha256"], after=source, build=newer["build"],
                questions=newer["questions"], previousRanks=stamp(a), currentRanks=stamp(b),
                changed=sum(x != y for x, y in zip(a, b, strict=True)),
                sql=ledger(rows[-1]["vectorSql"]), widened=stats["widened"],
                controls=stats["directChecks"], seconds=stats["seconds"],
                workers=memory(read_json(right.with_suffix(".memory.json").read_bytes()), True))


def format_for(small_only, after_lookup):
    check(not after_lookup or small_only, "Lookup comparison uses the two small scopes")
    return LOOKUP_FORMAT if after_lookup else SMALL_FORMAT if small_only else FORMAT


def verify(result, original, revision, *, small_only=False, after_lookup=False):
    digest(revision, 40)
    expected = FINAL_SEARCH if after_lookup else AFTER
    requested = SIZES[:2] if small_only else SIZES
    check(set(result) == {"kind", "tests"} and result["kind"] == format_for(small_only, after_lookup)
          and set(result["tests"]) == set(requested),
          "Require two small scopes" if small_only else "Require all three sizes")
    seen = set()
    for size in requested:
        row = result["tests"][size]
        earlier = original[size]["candidate"]
        plan = earlier["build"]
        check(earlier["size"] == size and plan["searchHash"] == PERSONAL_SEARCH and
              row["before"] == earlier["sha256"] and
              row["questions"] == earlier["questions"] == HASHES[size] and
              row["build"] == dict(plan, revision=revision, searchHash=expected),
              "Different source or read plan")
        for k in ("before", "after"):
            check(digest(row[k]) not in seen, "Reused read log")
            seen.add(row[k])
        numbers(row, ("controls", "changed", "widened"))
        numbers(row, ("seconds",), True)
        sql = row["sql"]
        check(row["seconds"] > 0 and ledger(sql) == sql and
              sql["count"] == 1200 + row["widened"] and sql["controls"] == row["controls"],
              "Unexpected SQL totals")
        memory(row["workers"], shared=True)
        check(digest(row["previousRanks"]) == digest(row["currentRanks"])
              and row["changed"] == 0, "Rank or confirmation changed after plan revision")
    return seen


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("evidence", type=Path)
    p.add_argument("inputs",type=Path,nargs="+",help="Frozen logs then repeat logs in scale order")
    p.add_argument("--small-only",action="store_true",
                   help="Check only the two small sizes under a separate report identifier")
    p.add_argument("--after-lookup",action="store_true",
                   help="With --small-only, verify final lexical plan instead of background refresh")
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    sizes = SIZES[:2] if args.small_only else SIZES
    n = len(sizes)
    if len(args.inputs) != 2*n:
        p.error(f"Expected {n} original and {n} repeat logs")
    old = {k: read_json((args.evidence / f"raw-{k}.json").read_bytes()) for k in sizes}
    rows = {k: compare(a,b,k) for k,a,b in zip(sizes,args.inputs[:n],args.inputs[n:],strict=True)}
    result = dict(kind=format_for(args.small_only,args.after_lookup), tests=rows)
    for k, row in rows.items():
        print(k, "changed", row["changed"], "seconds", round(row["seconds"],2))
    verify(result, old, rows["10k"]["build"]["revision"], small_only=args.small_only,
           after_lookup=args.after_lookup)
    if args.out.exists():
        check(read_json(args.out.read_bytes()) == result, "Different repeat evidence")
    else:
        with args.out.open("x", encoding="utf8") as f:
            json.dump(result, f, indent=2, allow_nan=False)
            f.write("\n")
