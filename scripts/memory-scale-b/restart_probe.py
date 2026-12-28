"""Opt-in restart of ONLY the idle, pinned synthetic PostgreSQL fixture.

No replica and no host-wide cache operation. Requires an explicit expected
postmaster time. Existing runs cannot be continued across this boundary.
"""
import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys
import time

from cold_copy import EVICT
from million_fixture import DATABASE, VOLUME, profile, query, require, run
from run_capacity import BENCH, DATA, MODEL, capture, make_env, run_number


def measure(number, folder, expected):
    revision = capture("git", "rev-parse", "HEAD")
    require(not capture("git", "status", "--porcelain"), "Changed source")
    folder = folder.resolve(strict=True)
    log = folder / f"race{number}.log"
    mem = log.with_suffix(".memory.json")
    result = log.with_suffix(".json")
    require(not any(x.exists() for x in [log, mem, result]), "Existing measurement")
    env = make_env(DATA, MODEL, number, revision, "1m", 48, True)
    env.update(NODE_NO_WARNINGS="1", TMP=str(folder), TEMP=str(folder))
    cid, before = profile()
    require(datetime.fromisoformat(before["boot"]) == datetime.fromisoformat(expected)
            and not before["peers"], "Unexpected boot or active clients")
    lookup = f"SELECT oid FROM pg_database WHERE datname='{DATABASE}'"
    oid, = query(cid, lookup)
    require(oid.isdecimal() and run("exec", cid, "id", "-u", "postgres") == "999", "Bad owner")
    run("image", "inspect", "--format", "{{.Id}}", "python:3.12-slim")
    require(profile() == (cid, before), "Changed fixture")
    start = time.monotonic()
    # Wait indefinitely for a clean PostgreSQL shutdown, never SIGKILL.
    subprocess.run(["docker", "--context", "desktop-linux", "restart", "--timeout", "-1", cid],
                   check=True, timeout=120, stdout=subprocess.DEVNULL)
    for _ in range(60):
        try:
            run("exec", cid, "pg_isready", "-q", "-U", "mymuse_scale_b", "-d", DATABASE)
            break
        except subprocess.CalledProcessError:
            time.sleep(.5)
    current, after = profile()
    print("New postmaster", after["boot"], flush=True)
    require(current == cid and not after["peers"] and after["boot"] != before["boot"]
            and query(cid, lookup) == [oid], "Fixture changed during restart")
    restart = time.monotonic() - start
    # Roll back installation of the introspection extension if not already present.
    blocks = run("exec", cid, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "mymuse_scale_b",
                 "-d", DATABASE, "-c",
                 "BEGIN; CREATE EXTENSION IF NOT EXISTS pg_buffercache; "
                 "SELECT count(*) FROM pg_buffercache b JOIN pg_class r "
                 "ON b.relfilenode=pg_relation_filenode(r.oid) "
                 f"WHERE b.reldatabase={oid} AND r.relnamespace='public'::regnamespace; ROLLBACK")
    require(blocks == "0", "Shared buffers are warm")
    pages = json.loads(run("run", "--rm", "--pull=never", "--network=none", "--read-only",
                           "--user=999:999", "--mount",
                           f"type=volume,source={VOLUME},target=/copy,readonly,volume-subpath=base/{oid}",
                           "python:3.12-slim", "python", "-B", "-c", EVICT))
    print("Page check", pages, flush=True)
    require(pages["bytes"] > 8*2**30 and pages["resident"] < 1024, "File cache still warm")
    require(profile() == (cid, after), "Unexpected concurrent use")
    t = time.monotonic()
    trial = subprocess.run([sys.executable, "-B", BENCH/"live_service.py", "--shared-host",
                            "--memory-log", mem, log, BENCH/"pg-start-race.ts"], env=env, timeout=130)
    record = dict(revision=revision, before=before["boot"], after=after["boot"],
                  restartSeconds=restart, sharedBlocks=int(blocks), pages=pages,
                  elapsedSeconds=time.monotonic()-t, exit=trial.returncode)
    with result.open("x", encoding="utf8") as out:
        json.dump(record, out)
    trial.check_returncode()
    require(profile() == (cid, after), "Fixture changed during trial")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("number", type=run_number)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--restart-idle-boot", required=True)
    args = parser.parse_args()
    measure(args.number, args.folder, args.restart_idle_boot)
