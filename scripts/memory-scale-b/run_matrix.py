"""Run or independently rescore the isolated 30-cell PostgreSQL matrix.

Cells are separate child processes, not a continuous soak. Keep failed
attempts, a raw report per completed cell and immutable measurement windows.
"""
import argparse
import hashlib
import json
import os
from datetime import datetime
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import urlsplit

from run_window import DATA, MODEL, REPO, capture, environment, run_number
from score_matrix import LEVELS, SCENARIOS, assess, audit_level, need, number


CELLS = tuple((scene, clients) for scene in SCENARIOS for clients in LEVELS)
CONFIG = {"warmupMs": 120000, "perLevelMs": 300000, "sampleMs": 300000,
          "sampleIntervalMs": 10000, "consumerWorkers": 4, "totalSeconds": 0,
          "rateLimit": 0, "annDelayMs": 1}
PINNED = ("apps/server/src", "packages/domain/src", "scripts/memory-scale-b",
          "tests/setup.ts", "package.json", "package-lock.json")


def check_cell(report, scene, clients, *, coordinated=False, background=False):
    need(re.fullmatch(r"load-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-", report["runId"]),
         "Missing cell identity")
    need(re.fullmatch(r"[a-f0-9]{40}", report["revision"]), "Missing revision")
    need(report["environment"]["storage"] == "postgresql:isolated-pgvector"
         and report["ann"] == "mock", "Unexpected backend")
    # Older harnesses name the base preset 'smoke' even with explicit
    # timing flags. Check the observations and exact overrides, never the name.
    expected = dict(CONFIG, scenarios=[scene], concurrencyLevels=[clients])
    if coordinated:
        need(scene == "writeHeavy", "Only the fresh-write comparison admits a queue")
        expected["coordination"] = "scope-transaction-before-refresh" if background else "scope-before-refresh"
    need(report["config"] == expected and list(report["results"]) == [scene],
         "Wrong cell or setup")
    data = report["results"][scene]
    scopes = 4 if scene == "multiTenant" else 1
    need(data["scopes"] == scopes and data["reconcileOk"] is True
         and len(data["reconcile"]) == scopes and all(
             row["ok"] is True and row["expected"] == row["actual"] > 0
             for row in data["reconcile"]), "Missing reconciliation")
    end = None
    for name, duration in (("warmups", CONFIG["warmupMs"]), ("levels", CONFIG["perLevelMs"])):
        need(len(data[name]) == 1, "Missing or repeated measurement")
        t = data[name][0]
        start = datetime.fromisoformat(t["startedAt"])
        need(start.utcoffset() is not None and (end is None or start >= end),
             "Invalid cell interval")
        end = datetime.fromisoformat(t["finishedAt"])
        need(end.utcoffset() is not None and start <= end, "Invalid finish")
        audit_level(scene, clients, t, duration, 0, CONFIG["sampleIntervalMs"], name == "levels")
        points = [r["atMs"] for r in t["resources"]["history"]]
        # load_harness stops admitting work, records sampledMs, drains the
        # outbox, then cancels the resource timer. A tick during the drain
        # must neither fail a complete window nor fill a missing sample.
        need(points and all(number(ms) for ms in points) and
             points[-1] <= (end - start).total_seconds() * 1000 + 10 and
             all(0 < right-left <= 30000 for left, right in zip([0]+points, points)),
             "Resource sampling gap or sample outside process interval")
        active = [ms for ms in points if ms <= t["sampledMs"]]
        need(len(active) >= duration // CONFIG["sampleIntervalMs"] - 1 and
             t["sampledMs"] - active[-1] <= 30000, "Missing samples during measured work")
    first = datetime.fromisoformat(data["warmups"][0]["startedAt"])
    need(number(report["elapsedMs"]) and report["elapsedMs"] + 10 >= (end-first).total_seconds()*1000,
         "Invalid child elapsed time")
    return first, end


def combine(parts):
    """Ordered, complete, non-overlapping raw runs. No partial credit."""
    need(len(parts) == len(CELLS), "Incomplete matrix")
    seen = set()
    results = {}
    sources = []
    elapsed = 0
    gaps = []
    last = None
    for (scene, clients), raw in zip(CELLS, parts):
        r = json.loads(raw)
        start, end = check_cell(r, scene, clients)
        if last is None:
            revision = r["revision"]
            env = r["environment"]
        else:
            need(r["revision"] == revision and r["environment"] == env, "Mixed builds or hosts")
            need(start >= last, "Overlapping cells")
            gaps.append(round((start-last).total_seconds()*1000))
        need(r["runId"] not in seen, "Reused child run")
        seen.add(r["runId"])
        sources.append({"scenario":scene, "concurrency":clients, "preset":r["plan"],
                        "sha256":hashlib.sha256(raw).hexdigest()})
        last = end
        elapsed += r["elapsedMs"]
        block = r["results"][scene]
        grouped = results.setdefault(scene, {"scopes":block["scopes"], "warmups":[], "levels":[],
                                             "reconcile":[], "reconcileOk":True})
        for field in ("warmups", "levels", "reconcile"):
            grouped[field].extend(block[field])
    cfg = dict(CONFIG, scenarios=list(SCENARIOS), concurrencyLevels=list(LEVELS))
    result = assess(dict(revision=revision, environment=env, ann="mock", config=cfg,
                         results=results, elapsedMs=elapsed), "matrix")
    result.update(mode="independent-processes", sources=sources, betweenCellsMs=gaps,
                  warmups=[{k: v for k, v in entry.items() if k != "resources"}
                           for scene in SCENARIOS for entry in results[scene]["warmups"]])
    return result


def source_paths(folder, n):
    return [folder / f"cell{n}-{scene}-{c}.json" for scene, c in CELLS]


# Reverse the order in the second pair. A fixed-time test compares rates
# and latency, not equal sample counts or end-user request throughput.
WRITE_PAIR = ((8,False), (8,True), (32,True), (32,False))


def jobs(folder, n, paired, *, only_32=False):
    need(not only_32 or paired, "Focused write comparison requires a pair")
    if paired:
        schedule = WRITE_PAIR[2:] if only_32 else WRITE_PAIR
        return [(folder / f"writes{n}-{clients}-{'queued' if active else 'direct'}.json",
                 "writeHeavy", clients, active) for clients, active in schedule]
    return [(path, scene, c, False) for path, (scene, c) in zip(source_paths(folder,n), CELLS)]


def compare_writes(parts, *, background=False, only_32=False):
    # A focused retry is a separate protocol. Never accept a partial
    # four-cell result, or combine 8-client cells across revisions.
    need(not only_32 or background, "Only for transactional writers")
    schedule = WRITE_PAIR[2:] if only_32 else WRITE_PAIR
    need(len(parts) == len(schedule), "Incomplete write comparison")
    seen, rows = set(), []
    end = None
    for raw, (clients, active) in zip(parts, schedule, strict=True):
        report = json.loads(raw)
        start, finish = check_cell(report, "writeHeavy", clients, coordinated=active, background=background)
        if end is None:
            revision, env = report["revision"], report["environment"]
        else:
            need(env == report["environment"] and revision == report["revision"] and start >= end,
                 "Mixed or overlapping write comparison")
        end = finish
        need(report["runId"] not in seen, "Duplicate write run")
        seen.add(report["runId"])
        run = report["results"]["writeHeavy"]
        warm, level = run["warmups"][0], run["levels"][0]
        need(level["taskAttempts"] == level["taskAccepted"] == 0 and
             level["factsAccepted"] > 0 and level["writes"] > 0 and level["reads"] > 0,
             "Not an independent fact workload")
        row = {k:level[k] for k in ("concurrency","durationMs","sampledMs","startedAt","finishedAt",
               "requests","reads","writes","factsAccepted","retries409","statuses",
               "writeLatency","readLatency","backlog","consumerErrors","staleRejected")}
        if background:
            need("writePhases" in level and "failureSummary" in level, "Missing write timings")
            row.update(protocol="scope-transaction-before-refresh" if active else "direct",
                       writePhases=level["writePhases"], taskAttempts=level["taskAttempts"],
                       failureSummary=level["failureSummary"])
        rows.append(dict(row, coordinated=active, sha256=hashlib.sha256(raw).hexdigest(),
                         warmupMs=warm["sampledMs"], firstAt=warm["startedAt"], reconciled=True,
                         acceptedPerSecond=level["factsAccepted"] * 1000 / level["sampledMs"],
                         lostUpdates=level["assertions"]["lostUpdates"]))
    kind = "write-background-comparison" if background else "write-queue-comparison"
    return dict(kind="write-background-32-comparison" if only_32 else kind,
                revision=revision, environment=env, cells=rows,
                ann="mock", external="none", consumerWorkers=CONFIG["consumerWorkers"])


def storage_environment(live):
    """The storage harness uses a mock ANN and lexical scope probes only.

    Never advertise a live backend without preparePg and the embedding worker.
    Preserve the caller's environment for the separate real BGE/HTTP tests.
    """
    env = dict(live)
    env["MYMUSE_RETRIEVAL_BACKEND"] = "lexical"
    env.pop("MYMUSE_PG_BOUNDED", None)
    return env


def run_cell(path, scene, c, active, env, *, background=False):
    tmp = path.with_suffix(".tmp")
    args = ["node", "--import", "./tests/setup.ts", "--experimental-transform-types",
            "scripts/memory-scale-b/load_harness.ts", "--scenarios", scene, "--concurrency", str(c),
            "--warmup-s","120","--seconds","300","--sample-ms","10000","--rate","0",
            "--consumer-workers","4","--ann-delay-ms","1","--output","-"]
    if active:
        args.append("--coordinate-writes")
        if background:
            args.append("--background-writes")
    with tmp.open("xb") as raw, path.with_suffix(".log").open("xb") as log:
        subprocess.run(args, env=storage_environment(env), stdout=raw, stderr=log,
                       cwd=REPO, timeout=720, check=True)
    return tmp


def preflight(rev, container):
    need(os.name=="nt" and re.fullmatch("mymuse-accept-b-[0-9]{3,5}", container),
         "Use the isolated Windows PG container")
    need(shutil.disk_usage(DATA).free >= 16 * 2**30, "Insufficient space")
    need(capture("git", "rev-parse", "HEAD") == rev and
         not capture("git", "status", "--porcelain", "--", *PINNED), "Changed measurement sources")
    docker = ["docker","--context","desktop-linux"]
    need(capture(*docker,"port",container,"5432/tcp")=="127.0.0.1:25489",
         "Expected isolated loopback port")
    identity = capture(*docker, "exec", container, "psql", "-X", "-At", "-U", "mymuse_scale_b",
                       "-d", "mymuse_scale_b", "-c", "SELECT current_database(),current_user,"
                       "EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector')")
    need(identity == "mymuse_scale_b|mymuse_scale_b|t", "Wrong database identity")


def collect(n, container, resume=False, check=False, paired=False, *, background=False, only_32=False):
    need(not only_32 or background, "Only for transactional writers")
    need(not background or paired, "Use background admission only in a paired test")
    rev = capture("git", "rev-parse", "HEAD")
    preflight(rev, container)
    env = environment(DATA, MODEL, n, rev, 0, 0)
    env["DATABASE_URL"] = urlsplit(env.pop("MYMUSE_TEST_PG"))._replace(path="/mymuse_scale_b").geturl()
    paths = jobs(DATA / "reports", n, paired, only_32=only_32)
    prefix = 0
    for i, (path, scene, c, active) in enumerate(paths):
        need(not path.with_suffix(".tmp").exists(), "Preserve partial attempt; use a fresh number")
        if path.exists():
            need(resume and i == prefix, "Unexpected existing cell")
            report = json.loads(path.read_bytes())
            check_cell(report, scene, c, coordinated=active, background=background)
            need(report["revision"] == rev, "Resume revision mismatch")
            prefix += 1
        else:
            need(not path.with_suffix(".log").exists(), "Existing attempt; use a fresh number")
    if check:
        print(json.dumps({"revision":rev, "completed":prefix, "remaining":len(paths)-prefix}))
        return
    for path, scene, c, active in paths[prefix:]:
        preflight(rev, container)
        tmp = run_cell(path, scene, c, active, env, background=background)
        preflight(rev, container)
        report = json.loads(tmp.read_bytes())
        check_cell(report, scene, c, coordinated=active, background=background)
        need(report["revision"] == rev, "Child revision mismatch")
        tmp.rename(path)
        print("Verified", scene, c, "coordinated" if active else "direct", flush=True)


def process_plan(folder, first):
    jobs = []
    for offset, kind in enumerate(("fault", *("direct",)*3, *("parallel",)*3)):
        number = run_number(first + offset)
        path = folder / f"bg-{kind}{number}.json"
        tool = "probe-writer-timeout.ts" if not offset else "probe-process-writers.ts"
        args = ["node", "--import", "./tests/setup.ts", "--experimental-transform-types",
                "scripts/memory-scale-b/"+tool]
        if kind == "parallel":
            args.append("--ordered")
        jobs.append((path, args))
    return jobs


def run_process_pair(args):
    # One fault and two groups of three. Never fill a missing sample with a
    # different binary or a copied result from the preceding group.
    from score_process_pair import combine as score_probes
    need(not (args.write_pair or args.resume or args.rescore or args.out),
         "Use the standalone probe scorer for offline checks")
    folder = DATA / "reports"
    output = folder / f"process-score{args.number}.json"
    plan = process_plan(folder, args.number)
    revision = capture("git", "rev-parse", "HEAD")
    preflight(revision, args.container)
    need(not output.exists() and not any(p.exists() or p.with_suffix(".log").exists()
                                        for p,_ in plan), "Keep previous attempts. Choose fresh IDs")
    if args.check:
        print("Ready", [p.stem for p,_ in plan])
        return
    env = environment(DATA, MODEL, args.number, revision, 0, 0)
    env["DATABASE_URL"] = urlsplit(env.pop("MYMUSE_TEST_PG"))._replace(path="/mymuse_scale_b").geturl()
    for path, command in plan:
        preflight(revision, args.container)
        with path.with_suffix(".log").open("xb") as stderr:
            child = subprocess.run(command, cwd=REPO, env=storage_environment(env),
                                   stdout=subprocess.PIPE, stderr=stderr, timeout=140, check=True)
        sample = json.loads(child.stdout)
        need("revision" not in sample, "Unexpected source information")
        preflight(revision, args.container)
        with path.open("xb") as raw:
            raw.write(json.dumps(dict(sample, revision=revision), allow_nan=False).encode())
        print(path.stem, "measured", flush=True)
    evidence = score_probes(plan[0][0], [p for p,_ in plan[1:]])
    with output.open("x", encoding="utf8") as target:
        json.dump(evidence, target, indent=2, allow_nan=False)
        target.write("\n")
    print("Verified direct/coordinated conflicts", [t["conflicts"] for t in evidence["trials"]])


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("number", type=run_number)
    p.add_argument("--container", default="mymuse-accept-b-434")
    p.add_argument("--check", action="store_true")
    p.add_argument("--process-pair", action="store_true",
                   help="Independent fault probe plus six four-process admission trials")
    p.add_argument("--write-pair", action="store_true",
                   help="Separate direct/coordinated comparison at 8 and 32 clients")
    p.add_argument("--only-32", action="store_true",
                   help="Focused 32-client transactional/direct pair; distinct from a full comparison")
    p.add_argument("--background-writes", action="store_true",
                   help="Use the transactional background writer for the two coordinated cells")
    p.add_argument("--resume", action="store_true", help="Reuse a verified prefix only")
    p.add_argument("--rescore", type=Path, help="Offline only, folder containing raw cells")
    p.add_argument("--out", type=Path, help="New score file for offline rescore")
    args = p.parse_args()
    if args.only_32 and not args.background_writes:
        p.error("--only-32 requires --write-pair --background-writes")
    if args.background_writes and not args.write_pair:
        p.error("--background-writes requires --write-pair")
    if args.process_pair:
        return run_process_pair(args)
    if args.rescore:
        if not args.out or args.resume or args.check:
            p.error("--rescore requires --out and cannot launch or resume a test")
        folder, output = args.rescore, args.out
    else:
        if args.out:
            p.error("--out is for offline rescore only")
        folder = DATA / "reports"
        tag = "writes32" if args.only_32 else "writes" if args.write_pair else "matrix"
        output = folder / f"{tag}-score{args.number}.json"
        need(not output.exists(), "Existing report")
        collect(args.number, args.container, args.resume, args.check, args.write_pair,
                background=args.background_writes, only_32=args.only_32)
        if args.check:
            return
    paths = jobs(folder, args.number, args.write_pair, only_32=args.only_32)
    parts = [j[0].read_bytes() for j in paths]
    report = (compare_writes(parts, background=args.background_writes, only_32=args.only_32)
              if args.write_pair else combine(parts))
    with output.open("x", encoding="utf8") as stream:
        json.dump(report, stream, allow_nan=False, indent=2)
        stream.write("\n")
    if args.write_pair:
        print(json.dumps({"cells": len(report["cells"]), "acceptedPerSecond":
                          [row["acceptedPerSecond"] for row in report["cells"]]}))
    else:
        print(json.dumps({"cells":len(report["cells"]), "pass":report["pass"], "totals":report["totals"]}))


if __name__ == "__main__":
    main()
