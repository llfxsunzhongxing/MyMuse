"""Compare lexical candidate plans, separate from all retrieval and HTTP scores.

Use two clean pinned checkouts against a verified test PostgreSQL session.
The 200 positions include an earlier slow example. These are diagnostics,
never an independent holdout. We issue EXPLAIN ANALYZE in read-only mode
with a fixed exact vector pool and no answer labels or inference.
"""
import argparse
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
import subprocess

from check_watermark import identify
from run_local_probe import DATA, MODEL, capture, continuation, make_env, origin, run_number, sample
from score_capacity import check, digest, numbers
from score_plan_refresh import AFTER
from score_raw_pairs import HASHES

FORMAT = "mymuse.lexical-plans.v1"
REFERENCE = "85c26bf43df1be5a07044e619040af0963f409438f71510745698b24c3d463c7"
TARGETS = {
    "before": ("681ed655761aaf9b2c21f55ee882134679c73057", AFTER),
    "after": ("7a3f0f05df780643f5b30b66db778dd540b62f36", "a1439d9f60f3b338bad02021faebf4cbd4be5c32b9ab939777414a5d0df06159"),
}
ORDER = ("before", "after", "after", "before")


def source():
    return Path(__file__).with_name("lookup-profile.mjs").read_text(encoding="utf8")


def summarize(payload):
    rows = payload["results"]
    indices = [r["index"] for r in rows]
    expected = [i for i in [*range(100), *range(300,400)] if i % 8 != 7]
    check(payload["reference"] == REFERENCE and indices == expected,
          "Changed diagnostic input, bypass or missing candidate plan")
    for r in rows:
        numbers(r, ("index", "reads", "hits", "micros", "removed"))
        check(type(r["global"]) is bool and (r["global"] or not r["removed"]),
              "Unexpected global filter count")
    keys = [[r["index"], digest(r["params"])] for r in rows]
    elapsed = sorted(r["micros"] for r in rows)
    return dict(tested=200, explained=len(rows), inputs=sha256(json.dumps(keys).encode()).hexdigest(),
                readBlocks=sum(r["reads"] for r in rows), hitBlocks=sum(r["hits"] for r in rows),
                publicationScans=sum(r["global"] for r in rows),
                maxFiltered=max(r["removed"] for r in rows),
                p95Us=elapsed[ceil(.95*len(rows))-1], maxUs=elapsed[-1])


def verify(report, session, revision):
    digest(session)
    check(report["format"] == FORMAT and report["questions"] == HASHES["1m"]
          and report["session"] == session and report["reference"] == REFERENCE
          and report["probe"] == sha256(source().encode()).hexdigest()
          and revision == TARGETS["after"][0] and len(report["runs"]) == len(ORDER),
          "Wrong plan profiler, corpus, session, or application")
    check(len({digest(r["inputs"]) for r in report["runs"]}) == 1, "Different candidate parameters")
    for k, row in zip(ORDER, report["runs"], strict=True):
        numbers(row, ("tested", "explained", "readBlocks", "hitBlocks", "publicationScans",
                      "maxFiltered", "p95Us", "maxUs"))
        check((row["revision"], row["searchHash"]) == TARGETS[k] and row["which"] == k
              and row["tested"] == 200 and row["explained"] == 175
              and row["maxUs"] >= row["p95Us"] and row["publicationScans"] <= row["explained"]
              and (row["publicationScans"] or not row["maxFiltered"]),
              "Inconsistent candidate plan summary")


def measure(old, new, session, number):
    older, newer = identify(old), identify(new)
    check((older, newer) == (TARGETS["before"][0], TARGETS["after"][0])
          and capture("git","diff","--name-only",older,newer,"--","apps","packages",
                      "tests/setup.ts","package*.json","benchmarks/memory-scale-b")
          == "apps/server/src/pg-lookup.ts", "Expected lexical-only change in pinned checkouts")
    prior, receipt = origin(session)
    rev = capture("git", "rev-parse", "HEAD")
    env = make_env(DATA, MODEL, number, rev, "1m", 48, True)
    src = source().encode()
    ref = DATA / "reports/oracle548.json"
    check(sha256(ref.read_bytes()).hexdigest() == REFERENCE, "Changed diagnostic reference")
    previous = sample(env, rev, prior, "1m")
    env.update(PROBE_QUESTIONS=str(DATA / "corpus/scale301/scoped-queries-capacity-1000000-s20261221.jsonl"),
               PROBE_REFERENCE=str(ref), PROBE_DIGEST=HASHES["1m"], PROBE_BOOT=previous["boot"])
    results = []
    for which in ORDER:
        tree = old if which == "before" else new
        version, fingerprint = TARGETS[which]
        check(identify(tree) == version, "Changed application checkout")
        response = subprocess.run(
            ["node","--experimental-transform-types","--import","./tests/setup.ts","--input-type=module","-"],
            cwd=tree, env=dict(env, PROBE_APP=fingerprint, MYMUSE_BENCH_REVISION=version),
            capture_output=True, input=src, timeout=240)
        check(not response.returncode and identify(tree) == version, "Incomplete read-only EXPLAIN run")
        point = sample(env,rev,prior,"1m")
        continuation(previous, point)
        previous = point
        row = summarize(json.loads(response.stdout))
        results.append(dict(which=which, revision=version, searchHash=fingerprint, **row))
        print(which, "publication scans", row["publicationScans"], "max filtered", row["maxFiltered"],
              "p95 us", row["p95Us"], "max us", row["maxUs"], flush=True)
    report = dict(format=FORMAT, session=receipt, questions=HASHES["1m"], reference=REFERENCE,
                  probe=sha256(src).hexdigest(), runs=results)
    verify(report, receipt, newer)
    return report


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("before", type=Path)
    p.add_argument("after", type=Path)
    p.add_argument("session", type=run_number)
    p.add_argument("number", type=run_number)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    check(not args.out.exists(), "Use a fresh path")
    result = measure(args.before, args.after, args.session, args.number)
    with args.out.open("x", encoding="utf8") as out:
        json.dump(result, out, allow_nan=False, indent=2)
        out.write("\n")
