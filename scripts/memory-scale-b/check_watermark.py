"""Repeat one held-row contention probe in two clean local source trees.

Run this only on the private PostgreSQL fixture. The old application must
reproduce the blocked init, and the new one must commit under the same hold.
"""
import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from time import time_ns
from urllib.parse import urlsplit

from run_matrix import (DATA, MODEL, PINNED, REPO, capture, environment,
                        run_number, storage_environment)
from run_local_probe import origin
from score_capacity import check, digest, numbers

FILE = "scripts/memory-scale-b/probe-watermark-contention.ts"
KIND = "projection-watermark-row-v1"
ROUNDS = 5


def script():
    return (REPO / FILE).read_text(encoding="utf8").replace("../../apps/server", "./apps/server")


def verify(report, old, new, session):
    check(report["session"] == digest(session), "Different PG session")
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


INSPECT = r"""
const { Client }=require("pg");
const c=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000,query_timeout:10000});
(async()=>{
  await c.connect();
  try {
    await c.query("BEGIN READ ONLY");
    const {rows:[row]}=await c.query(
      "SELECT current_database() db,current_user usr,pg_postmaster_start_time()::text boot,"+
      "current_setting('server_version_num') version,pg_size_bytes(current_setting('shared_buffers')) buffers,"+
      "(SELECT extversion FROM pg_extension WHERE extname='vector') vector,"+
      "(SELECT COUNT(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) peers");
    console.log(JSON.stringify(row));
    await c.query("ROLLBACK");
  } finally {await c.end()}
})().catch(()=>{console.error("Fixture inspection failed");process.exit(1)})
"""


def fixture(row, saved):
    check(row["db"] == row["usr"] == "mymuse_scale_b" and row["version"] == "160015"
          and row["vector"] == "0.8.7" and type(row["peers"]) is int and row["peers"] == 0
          and int(row["buffers"]) == saved["sharedBuffers"]
          and datetime.fromisoformat(row["boot"]) == datetime.fromisoformat(saved["boot"]),
          "Expected idle synthetic database in the verified session")


def check_target(number, revision, prior):
    check(capture("git","rev-parse","HEAD") == revision and
          not capture("git","status","--porcelain","--",*PINNED), "Dirty runner")
    env = storage_environment(environment(DATA, MODEL, number, revision, 0, 0))
    target = urlsplit(env.pop("MYMUSE_TEST_PG"))._replace(path="/mymuse_scale_b")
    check(target.scheme == "postgresql" and target.hostname == "127.0.0.1"
          and target.port == 25489 and target.username == "mymuse_scale_b"
          and not target.query and not target.fragment, "Unexpected test target")
    env["DATABASE_URL"] = target.geturl()
    raw = subprocess.run(["node","-e",INSPECT], cwd=REPO, env=env, capture_output=True,
                         timeout=20, check=True)
    fixture(json.loads(raw.stdout), prior)


def measure(old_tree, new_tree, number, session):
    prior, receipt = origin(session)
    old, new = identify(old_tree), identify(new_tree)
    rev = capture("git", "rev-parse", "HEAD")
    check(capture("git","diff","--name-only", old, new, "--", "apps", "packages",
                  "tests/setup.ts","package*.json") == "apps/server/src/memory-projection.ts",
          "Expected only a change in the projection code")
    source = script()
    trials = []
    check_target(number, rev, prior)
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
    check_target(number, rev, prior)
    result = dict(kind=KIND, session=receipt, script=sha256(source.encode()).hexdigest(), trials=trials)
    verify(result, old, new, receipt)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("baseline", type=Path)
    p.add_argument("candidate", type=Path)
    p.add_argument("number", type=run_number)
    p.add_argument("--session", required=True, type=run_number, help="Verified container session receipt")
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args()
    check(not args.out.exists(), "Keep previous evidence")
    report = measure(args.baseline, args.candidate, args.number, args.session)
    with args.out.open("x", encoding="utf8") as stream:
        json.dump(report, stream, allow_nan=False, indent=2)
        stream.write("\n")
    print("Verified held-row comparison", ROUNDS, "pairs")
