"""Run one fresh, sequential million-row regression on the local test fixture."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from million_fixture import snapshot
from run_capacity import DATA, REPO, capture, run_number, verify_source
from score_capacity import check

HERE = Path(__file__).resolve().parent
PANELS = ("dialogue", "clues", "occupied")


def paths(folder, first):
    ids = [run_number(first + i) for i in range(6)]
    names = ["quality", "quality", "http", *PANELS]
    raw = [folder / f"{key}{n}.log" for key, n in zip(names, ids, strict=True)]
    outputs = [folder / f"accept{ids[2]}.json", *(path.with_suffix(".json") for path in raw[3:])]
    return raw, outputs, folder / f"resources{first}.jsonl"


def commands(first):
    ids = [str(run_number(first + i)) for i in range(6)]
    return [
        [HERE / "run_capacity.py", "1m", ids[0], ids[2]],
        *(
            [HERE / "run_clarification.py", "1m", kind, n]
            for kind, n in zip(PANELS, ids[3:], strict=True)
        ),
    ]


def verify_budget(sample):
    check(
        sample["limit"] >= sample["recommended"] > 0
        and sample["memorySwap"] == sample["limit"]
        and sample["nanoCpus"] == 4000000000,
        "Check million_fixture.py. Review the cache budget before using --fit.",
    )
    check(sample["peers"] == 0, "Other clients still connected to the dedicated server")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=run_number, help="Six unused consecutive measurement IDs")
    parser.add_argument("--check", action="store_true", help="Read-only preflight")
    args = parser.parse_args()
    check(os.name == "nt", "Use the original Windows/pgvector acceptance fixture")
    os.environ["DOCKER_CONTEXT"] = "desktop-linux"
    rev = capture("git", "rev-parse", "HEAD")
    verify_source(rev)
    raw, outputs, journal = paths(DATA / "reports", args.first)
    check(not any(f.exists() for f in [*raw, *outputs, journal]), "Choose six fresh IDs")
    check(
        not capture("git", "status", "--porcelain", "--", "scripts/memory-scale-b"),
        "Uncommitted acceptance scripts",
    )
    stages = commands(args.first)

    def run(command, *flags):
        subprocess.run([sys.executable, "-B", "-u", *command, *flags], cwd=REPO, check=True)

    for command in stages:
        run(command, "--check")
    initial = snapshot()
    verify_budget(initial)
    if args.check:
        print("Fresh million-row run ready", rev)
        return
    with journal.open("x", encoding="utf8") as f:
        for stage, command in zip(("capacity", *PANELS), stages, strict=True):
            verify_source(rev)
            before = snapshot()
            verify_budget(before)
            check(before["boot"] == initial["boot"], "Server restarted before stage")
            print("Starting", stage, before["at"], flush=True)
            record = {"stage": stage, "revision": rev, "before": before, "completed": False}
            try:
                run(command)
                verify_source(rev)
                record["completed"] = True
            finally:
                # Also retain the observed resource window after a failed child.
                record["after"] = snapshot()
                print(json.dumps(record), file=f, flush=True)
            check(record["after"]["boot"] == before["boot"], "Server restarted during stage")
    print("Completed all six full runs", args.first, flush=True)


if __name__ == "__main__":
    main()
