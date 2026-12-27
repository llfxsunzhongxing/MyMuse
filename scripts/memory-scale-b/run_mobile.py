"""Loopback mobile read rehearsal on the existing synthetic 1M fixture."""
import argparse
from pathlib import Path
import subprocess
import sys

from run_capacity import DATA, MODEL, REPO, make_env


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("log", type=Path, help="new local diagnostics file")
    parser.add_argument("--samples", default=1200, type=int)
    args = parser.parse_args()
    if not 8 <= args.samples <= 1200 or args.log.exists():
        parser.error("Use 8..1200 scoped samples and a new file")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    env = make_env(DATA, MODEL, 4999, head, "1m", 48, False)
    env.update(
        MYMUSE_BENCH_SAMPLES=str(args.samples), MYMUSE_PUSH="false",
        TEMP=str(args.log.resolve().parent), TMP=str(args.log.resolve().parent),
    )
    base = Path("benchmarks/memory-scale-b")
    return subprocess.call(
        [sys.executable, "-B", "-u", base / "live_service.py",
         args.log.resolve(), base / "pg-mobile-http.ts"],
        cwd=REPO, env=env,
    )


if __name__ == "__main__":
    raise SystemExit(main())
