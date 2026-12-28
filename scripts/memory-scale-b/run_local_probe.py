"""Run a scoped local probe against the SAME verified PostgreSQL boot.

For hosts where the client can talk to the dedicated loopback DB but has no
Docker management access. This never creates, restarts or resizes a server.
The PG and BGE clients, duration, SQL limits and scoring are unchanged. Mark
these results separately. Optionally --meter adds a separate Docker reading
outside each complete batch, never inside the timed queries.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

from run_capacity import BENCH, DATA, MODEL, PRESETS, REPO, capture, make_env, run_number
from run_clarification import grade as grade_panel
from run_million import paths
from score_capacity import BGE, check, grade, log, suite
from verify_million import read_json, window
from verify_local_probe import COUNTERS, MINIMUM_FREE_MIB, validate_prefix

# Query the peer, not a user-supplied socket or a DATABASE_URL from the shell.
# The client has no application imports. All preflight statements are read-only.
INSPECT = r"""
const {Client}=require('pg');
const c=new Client({connectionString:process.env.MYMUSE_CAPACITY_PG,
                    connectionTimeoutMillis:5000,query_timeout:12000});
(async()=>{
  await c.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const {rows:[r]}=await c.query(
      "SELECT current_database() AS db,current_user AS usr,pg_postmaster_start_time()::text AS boot, "+
      "current_setting('server_version_num') AS version, (SELECT extversion FROM pg_extension WHERE extname='vector') AS vector, "+
      "(SELECT COUNT(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) AS peers,"+
      "d.deadlocks,d.temp_bytes,b.idx_blks_read,b.idx_blks_hit,pg_relation_size(i.indexrelid) AS bytes,"+
      "pg_size_bytes(current_setting('shared_buffers')) buffers,i.indisvalid AND i.indisready AS valid,"+
      "pg_get_indexdef(i.indexrelid) LIKE '%halfvec_cosine_ops%' AS half, "+
      "(SELECT option_value FROM pg_options_to_table(t.reloptions) WHERE option_name='lists') AS lists "+
      "FROM pg_stat_database d CROSS JOIN pg_statio_user_indexes b "+
      "JOIN pg_index i ON i.indexrelid=b.indexrelid JOIN pg_class t ON t.oid=b.indexrelid "+
      "JOIN pg_am a ON a.oid=t.relam AND a.amname='ivfflat' "+
      "WHERE d.datname=current_database() AND b.indexrelid='public.memory_bounded_ivf'::regclass "+
      "AND i.indrelid='public.memory_chunks'::regclass");
    await c.query("ROLLBACK");
    console.log(JSON.stringify(r));
  } finally {await c.end()}
})().catch(()=>{console.error("Isolated database identity check failed");process.exit(1)});
"""


def origin(first):
    raw = (DATA / "reports" / f"resources{run_number(first)}.jsonl").read_bytes()
    rows = [read_json(b) for b in raw.splitlines()]
    check(rows and re.fullmatch("[a-f0-9]{40}", rows[0]["revision"]), "Missing boot receipt")
    return window(rows, rows[0]["revision"])[-1]["after"], sha256(raw).hexdigest()


def verify(row, prior, size):
    check(row["usr"] == "mymuse_scale_b" and row["db"] == "mymuse_capacity" + size
          and row["version"] == "160015" and row["vector"] == "0.8.7"
          and row["valid"] is True and row["half"] is True and type(row["peers"]) is int and row["peers"] == 0,
          "Wrong or busy PG fixture")
    check(datetime.fromisoformat(row["boot"]) == datetime.fromisoformat(prior["boot"])
          and int(row["buffers"]) == prior["sharedBuffers"], "Server restarted or changed")
    values = {k: int(row[k]) for k in
              ("lists", "bytes", "deadlocks", "temp_bytes", "idx_blks_read", "idx_blks_hit")}
    check(all(i >= 0 for i in values.values()) and values["bytes"] > 0 and values["lists"] > 0,
          "Missing IVFFlat")
    if size == "1m":
        check(values["lists"] == prior["lists"] == 1536, "Unexpected million-row index")
    return dict(boot=prior["boot"], at=datetime.now(timezone.utc).isoformat(), **values)


def sample(env, revision, prior, size):
    check(capture("git", "rev-parse", "HEAD") == revision and
          not capture("git", "status", "--porcelain"), "Modified source")
    target = urlsplit(env["MYMUSE_CAPACITY_PG"])
    check(target.scheme == "postgresql" and target.hostname == "127.0.0.1"
          and target.port == 25489 and target.username == "mymuse_scale_b"
          and target.path == "/mymuse_capacity" + size and not target.query and not target.fragment,
          "Invalid local target")
    p = subprocess.run(["node", "-e", INSPECT], cwd=REPO, env=env, capture_output=True,
                       check=True, timeout=20)
    return verify(json.loads(p.stdout), prior, size)


def stage(size, mode, inputs):
    oracle, _ = PRESETS[size]
    if mode in ("development", "holdout", "dated"):
        check(size == "1m" and inputs and inputs.is_dir(), "Need locked cue directory")
        return [("cues", "pg-cues.ts", [inputs.resolve(), mode])]
    check(not inputs, "Cue folder is only valid with a cue partition")
    check(mode in ("raw", "small", "six"), "Unknown probe")
    if mode == "small":
        check(size in ("10k", "100kv4"), "Use the six-stage protocol for the million run")
    if mode == "six":
        check(size == "1m", "Six-stage verification is only defined for 1m")
    jobs = []
    for k in range(1 if mode == "raw" else 2):
        file = DATA / "reports" / f"oracle{oracle+k}.json"
        ref = json.loads(file.read_bytes())
        check(ref["scoped"] is True and ref["assisted"] is bool(k) and ref["scale"] == size
              and ref["model"] == BGE and ref["samples"] == 1200, "Unregistered oracle")
        jobs.append(("quality", "pg-quality.ts", [file, "--scoped"] + (["--assisted"] if k else [])))
    if mode != "raw":
        jobs.append(("http", "pg-capacity-http.ts", ["--scoped"]))
    if mode == "six":
        jobs.extend([("dialogue", "pg-dialogue.ts", []),
                     ("clues", "pg-clues.ts", []),
                     ("occupied", "pg-clues.ts", ["--occupied"])])
    return jobs


def inspect_result(index, key, raw, size, revision):
    path = raw[index]
    rows, digest = log(path)
    report = None
    if key == "quality":
        build, _ = suite(rows, size, index == 1)
    elif key == "cues":
        check(rows[-1]["stage"] == "end", "Incomplete cue run")
        build = rows[0]["build"]
    else:
        if key == "http":
            sources = [log(p) for p in raw[:2]] + [(rows, digest)]
            report = grade(*(t for t, _ in sources))
            report["sourceDigests"] = [s for _, s in sources]
        else:
            report = grade_panel(path, key, size)
        build = report["build"]
    check(build["revision"] == revision, "Build drift")
    return digest, report


def boundary(journal, count, receipt, prior, revision, first, jobs, raw, outputs):
    saved = journal.read_bytes()
    frames = [read_json(line) for line in saved.splitlines()]
    check(saved.endswith(b"\n") and len(frames) == count, "Not the next complete step")
    check(frames[0]["session"] == receipt and frames[0]["before"]["boot"] == prior["boot"]
          and datetime.fromisoformat(frames[0]["before"]["at"]) > datetime.fromisoformat(prior["at"]),
          "Session does not match the original boot")
    hashes, measured = [], None
    for index in range(count):
        key = jobs[index][0]
        digest, report = inspect_result(index, key, raw, "1m", revision)
        hashes.append(digest)
        if report is not None:
            check(read_json(outputs[index-2].read_bytes()) == report, "Saved result differs")
            if key == "http":
                measured = datetime.fromisoformat(report["http"]["at"])
    validate_prefix(frames, first, revision, hashes, measured)
    return frames[-1]["after"]


def continuation(previous, point):
    if previous:
        check(previous["boot"] == point["boot"] and previous["deadlocks"] == point["deadlocks"]
              and datetime.fromisoformat(previous["at"]) < datetime.fromisoformat(point["at"])
              and all(previous[k] <= point[k] for k in COUNTERS),
              "Server or PostgreSQL counters changed between batches")


@contextmanager
def record_stage(record, ledger, closing, observe=None):
    # A killed benchmark can still have a connection draining at the end.
    # Do not let a failed idle check replace the original worker failure.
    ran = False
    try:
        yield
        ran = True
    finally:
        try:
            point = closing()
            continuation(record["before"], point)
            record["after"] = point
            if observe is not None:
                observe(ran)
            # Even a successful client is incomplete without the closing
            # sample and (if requested) matching Docker observation.
            record["completed"] = ran
        except Exception:
            record["completed"] = False
            if ran:
                raise
            print("Closing sample unavailable for failed batch", file=sys.stderr)
        finally:
            print(json.dumps(record, allow_nan=False), file=ledger, flush=True)


def reserve(size, override=None):
    # The container's Linux page count can stay constant while Windows
    # pages the WSL working set back in. A cold million-row read therefore
    # needs more headroom than the combined BGE and Node resident sizes.
    floor = MINIMUM_FREE_MIB[size]
    if override is None:
        return floor
    check(type(override) is int and override >= floor,
          f"Minimum free memory for {size} is {floor} MiB, increase it or omit --min-free-mib")
    return override


def run(args):
    # Local module next to live_service.py. No additional packages or services.
    sys.path.insert(0, str(REPO / BENCH))
    try:
        from local_budget import starting_memory
    finally:
        sys.path.pop(0)
    check(os.name == "nt" and shutil.disk_usage(DATA).free >= 16*2**30, "Fixture unavailable")
    minimum = None if args.shared_host else reserve(args.size, args.min_free_mib)
    guard = ["--shared-host"] if args.shared_host else ["--min-free-mib", str(minimum)]
    starting_memory(minimum)
    rev = capture("git", "rev-parse", "HEAD")
    check(re.fullmatch("[a-f0-9]{40}", rev), "Missing source identity")
    prior, receipt = origin(args.session)
    if args.new_boot:
        # A new standalone measurement must never continue an older journal.
        fresh = datetime.fromisoformat(args.new_boot)
        check(fresh.tzinfo is not None and fresh > datetime.fromisoformat(prior["boot"])
              and args.mode != "six", "Expected a separate later PostgreSQL startup")
        prior = dict(prior, boot=args.new_boot)
        receipt = sha256((receipt + "/" + args.new_boot).encode()).hexdigest()
    folder = args.output.resolve()
    check(folder.is_dir() and shutil.disk_usage(folder).free >= 2*2**30, "Need report space")
    jobs = stage(args.size, args.mode, args.cues)
    raw = [folder / f"{key}{run_number(args.number+i)}.log" for i,(key,*_) in enumerate(jobs)]
    journal = folder / f"local-{args.mode}{args.number}.jsonl"
    outputs = paths(folder, args.number)[1] if args.mode == "six" else []
    if args.mode == "small":
        outputs = [folder / f"accept{args.number+2}.json"]
    check(args.step is None or args.mode == "six", "Use --step only in the six-stage suite")
    start, stop = (args.step-1, args.step) if args.step else (0, len(jobs))
    budgets = [p.with_suffix(".memory.json") for p in raw]
    for previous_budget in budgets[:start]:
        check(read_json(previous_budget.read_bytes()).get("profile") ==
              ("shared-host-v1" if args.shared_host else None), "Cannot mix host memory policies")
    all_paths = [*raw, *outputs, *budgets, journal]
    future = [*raw[start:], *outputs[max(0, start-2):], *budgets[start:]]
    check(not any((DATA / "reports" / p.name).exists() for p in all_paths)
          and not any(p.exists() for p in future) and journal.exists() == bool(start),
          "Run number already used or previous journal missing")
    meters = [p.with_suffix(".meter.json") for p in raw]
    check(not args.meter or (args.mode == "six" and args.step), "Meter one complete step at a time")
    check([p.exists() for p in meters] == [args.meter and i < start for i in range(len(raw))],
          "Incomplete or mixed resource windows")
    previous = (boundary(journal, start, receipt, prior, rev, args.number, jobs, raw, outputs)
                if start else None)
    env = make_env(DATA, MODEL, args.number, rev, args.size, PRESETS[args.size][1], True)
    env.update(TEMP=str(folder), TMP=str(folder))
    continuation(previous, sample(env, rev, prior, args.size))
    free, commit = starting_memory(minimum)
    print("Read-only preflight passed", args.mode, rev, "free MiB", free,
          "shared commit MiB" if args.shared_host else "required MiB",
          commit if args.shared_host else minimum, flush=True)
    if args.meter:
        from million_fixture import snapshot
        from verify_million import resource
        opening = resource(snapshot())
        check(opening["boot"] == prior["boot"] and not opening["oomKills"],
              "Live resource counters do not match this fixture")
        starting_memory(minimum)
    if args.check:
        return
    with journal.open("a" if start else "x", encoding="utf8") as ledger:
        for index in range(start, stop):
            path = raw[index]
            key, script, flags = jobs[index]
            before = sample(env, rev, prior, args.size)
            continuation(previous, before)
            starting_memory(minimum)
            record = dict(kind="pg-only-v1", session=receipt, revision=rev, size=args.size,
                          stage=path.stem, completed=False, before=before)
            print("Starting", path.name, rev, flush=True)
            def observe(completed):
                meter = dict(stage=path.stem, revision=rev, before=opening,
                             after=resource(snapshot()), completed=completed)
                with meters[index].open("x", encoding="utf8") as stream:
                    json.dump(meter, stream, allow_nan=False)
                    stream.write("\n")

            with record_stage(record, ledger, lambda: sample(env, rev, prior, args.size),
                              observe if args.meter else None):
                child = env.copy()
                if key in ("quality", "http"):
                    child.update(MYMUSE_BENCH_SAMPLES="144" if key == "http" else "1200",
                                 MYMUSE_BENCH_WRITES="24")
                subprocess.run([sys.executable, "-B", "-u", BENCH/"live_service.py",
                                "--memory-log", budgets[index], *guard,
                                path, BENCH/script, *flags], cwd=REPO, env=child, check=True)
                record["sha256"], report = inspect_result(index, key, raw, args.size, rev)
                if report is not None:
                    with outputs[index-2].open("x", encoding="utf8") as out:
                        json.dump(report, out, indent=2, allow_nan=False)
                        out.write("\n")
                    if key == "http":
                        print("Capacity gates", report["gates"], flush=True)
            previous = record["after"]
            print("Working sets", budgets[index].read_text(encoding="utf8").strip(), flush=True)
    print("Completed PG-only probes", stop-start, "through step", stop, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=run_number, help="Original resource window on the same live server")
    parser.add_argument("size", choices=("1m","100kv4","10k"))
    parser.add_argument("mode", choices=("raw","small","six","development","holdout","dated"))
    parser.add_argument("number",type=run_number)
    parser.add_argument("output",type=Path,help="Existing private report directory")
    parser.add_argument("--cues",type=Path)
    parser.add_argument("--check",action="store_true")
    parser.add_argument("--step", type=int, choices=range(1, 7),
                        help="Run just this step in order, re-checking earlier evidence")
    parser.add_argument("--meter", action="store_true",
                        help="Inspect existing Docker counters at each boundary without resizing")
    memory = parser.add_mutually_exclusive_group()
    memory.add_argument("--shared-host", action="store_true",
                        help="Explicit shared-host mode with commit and emergency RSS checks")
    memory.add_argument("--min-free-mib", type=int,
                        help="Only increase the startup reserve above 4096/2560/2048 MiB for 1m/100kv4/10k")
    parser.add_argument("--new-boot", help="Pin an independently verified later PostgreSQL start time for standalone measurements")
    run(parser.parse_args())
