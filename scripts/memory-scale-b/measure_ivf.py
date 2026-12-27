"""Measure 49 fixed vector queries in four passes, without warming via user data."""

import argparse
import json
from math import ceil
import os
from pathlib import Path
import subprocess
import sys

from million_fixture import snapshot
from run_capacity import BENCH, DATA, MODEL, REPO, capture, make_env, run_number, verify_source
from score_capacity import BGE, check, digest, log, numbers


def summary(rows):
    check(
        rows
        and rows[0]["stage"] == "start"
        and rows[0]["size"] == 49
        and rows[0]["model"] == BGE
        and rows[-1] == {"stage": "end"},
        "Incomplete performance probe",
    )
    intro = rows[0]
    probes = rows[1:-1]
    check(
        all(r["stage"] == "query" for r in probes)
        and [(r["pass"], r["slot"]) for r in probes]
        == [(i, j) for i in range(4) for j in range(49)],
        "Missing or repeated query",
    )

    def group(samples):
        ok = [r for r in samples if r.get("cancelled") is not True]
        for r in ok:
            numbers(r, ("ms", "readMs"), True)
            numbers(r, ("blocks", "temp"))
            check(0 < r["ms"] and r["readMs"] <= r["ms"], "Inconsistent I/O time")
        late = len(samples) - len(ok)
        if not ok:
            return dict(n=len(samples), cancelled=late)
        ms = sorted(r["ms"] for r in ok)
        return dict(
            n=len(samples),
            cancelled=late,
            p50=ms[ceil(len(ms) * 0.50) - 1],
            p95=ms[ceil(len(ms) * 0.95) - 1],
            max=ms[-1],
            elapsedMs=round(sum(ms), 3),
            readMs=round(sum(r["readMs"] for r in ok), 3),
            reads=sum(r["blocks"] for r in ok),
            temp=sum(r["temp"] for r in ok),
        )

    return {
        "revision": digest(intro["revision"], 40),
        **{key: digest(intro[key]) for key in ("cohort", "statement", "model", "source")},
        "first": group(probes[:49]),
        "repeat": group(probes[49:]),
    }


def regrade(path):
    rows, sha = log(path)
    return {**summary(rows), "sha256": sha}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("number", type=run_number)
    p.add_argument("--rescore", type=Path, help="Directory of private logs")
    args = p.parse_args()
    n = args.number
    folder = args.rescore or DATA / "reports"
    raw = folder / f"ivf{n}.log"
    target = raw.with_suffix(".json")
    if args.rescore:
        prior = json.loads(target.read_bytes())
        check(regrade(raw) == prior["query"], "Measurements differ from the log")
        print("Verified", n)
        return
    check(os.name == "nt" and not raw.exists() and not target.exists(), "Use a fresh local ID")
    os.environ["DOCKER_CONTEXT"] = "desktop-linux"
    rev = capture("git", "rev-parse", "HEAD")
    verify_source(rev)
    env = make_env(DATA, MODEL, n, rev, "1m", 48, True)
    before = snapshot()
    check(before["peers"] == 0, "Expected idle fixture")
    subprocess.run(
        [sys.executable, "-B", "-u", BENCH / "live_service.py", raw, BENCH / "pg-ivf-io.ts"],
        cwd=REPO,
        env=env,
        check=True,
    )
    after = snapshot()
    verify_source(rev)
    result = regrade(raw)
    check(
        result["revision"] == rev
        and before["boot"] == after["boot"]
        and before["limit"] == after["limit"],
        "Fixture changed",
    )
    with target.open("x", encoding="utf8") as f:
        json.dump(
            dict(id=n, before=before, after=after, query=result), f, indent=2, allow_nan=False
        )
        f.write("\n")
    print(json.dumps({k: result[k] for k in ("first", "repeat")}))


if __name__ == "__main__":
    main()
