"""Repeat one held-row contention probe in two clean local source trees.

Run this only on the private PostgreSQL fixture. The old application must
reproduce the blocked init, and the new one must commit under the same hold.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from time import time_ns
from urllib.parse import urlsplit

from run_matrix import (DATA, MODEL, PINNED, REPO, capture, environment, preflight,
                        run_number, storage_environment)
from score_capacity import check, digest, numbers

FILE = "scripts/memory-scale-b/probe-watermark-contention.ts"
KIND = "projection-watermark-row-v1"
ROUNDS = 5


def script():
    return (REPO / FILE).read_text(encoding="utf8").replace("../../apps/server", "./apps/server")


def verify(report, old, new):
    check(report["kind"] == KIND and old != new and len(report["trials"]) == 2*ROUNDS
          and report["script"] == sha256(script().encode()).hexdigest(),
          "Unknown watermark protocol or different probe")
    digest(old, 40)
    digest(new, 40)
    end = 0
    for i, row in enumerate(report["trials"]):
        fixed = i % 2 == 1
        numbers(row, ("startMs", "endMs", "committed", "watermark", "verified"))
        check(row["revision"] == (new if fixed else old)
              and end <= row["startMs"] < row["endMs"]
              and row["action"] == ("ok" if fixed else "blocked")
              and row["stage"] == ("other" if fixed else "init")
              and row["committed"] == int(fixed)
              and row["watermark"] == 2 and row["verified"] == 1, "Incorrect held-row result")
        end = row["endMs"]


def identify(folder):
    git = ("git","-C", str(folder.resolve()))
    check(not capture(*git, "status", "--porcelain", "--", *PINNED, "packages"),
          "Modified application")
    return capture(*git, "rev-parse", "HEAD")


def measure(old_tree, new_tree, number):
    old, new = identify(old_tree), identify(new_tree)
    rev = capture("git", "rev-parse", "HEAD")
    check(capture("git","diff","--name-only", old, new, "--", "apps", "packages",
                  "tests/setup.ts","package*.json") == "apps/server/src/memory-projection.ts",
          "Expected only a change in the projection code")
    source = script()
    trials = []
    preflight(rev, "mymuse-accept-b-434")
    for folder, version in [(old_tree,old),(new_tree,new)] * ROUNDS:
        check(identify(folder) == version, "Checkout changed")
        env = storage_environment(environment(DATA, MODEL, number, version, 0, 0))
        env["DATABASE_URL"] = urlsplit(env.pop("MYMUSE_TEST_PG"))._replace(path="/mymuse_scale_b").geturl()
        cmd = ["node","--import","./tests/setup.ts","--experimental-transform-types",
               "--input-type=module-typescript","-e",source]
        if version == old:
            cmd.extend(["--","--expect-init-timeout"])
        start = time_ns() // 1_000_000
        out = subprocess.run(cmd, cwd=folder, env=env, capture_output=True, timeout=22, check=True)
        row = json.loads(out.stdout)
        trials.append(dict(row, revision=version, startMs=start, endMs=time_ns() // 1_000_000))
        check(identify(folder) == version, "Checkout changed")
    preflight(rev, "mymuse-accept-b-434")
    result = dict(kind=KIND, script=sha256(source.encode()).hexdigest(), trials=trials)
    verify(result, old, new)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("baseline", type=Path)
    p.add_argument("candidate", type=Path)
    p.add_argument("number", type=run_number)
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args()
    check(not args.out.exists(), "Keep previous evidence")
    report = measure(args.baseline, args.candidate, args.number)
    with args.out.open("x", encoding="utf8") as stream:
        json.dump(report, stream, allow_nan=False, indent=2)
        stream.write("\n")
    print("Verified held-row comparison", ROUNDS, "pairs")
