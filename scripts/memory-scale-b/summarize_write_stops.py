"""Keep aborted write comparisons separate from completed matrix cells.

A legacy queue-wait error could also signal a PostgreSQL lock timeout.
Record the callback phases and counts that actually accompanied the error.
An exit log without a process receipt never earns a completed write.
"""
import argparse
from datetime import datetime
from hashlib import sha256
from math import isclose
import json
from pathlib import Path
import re

from score_capacity import check, digest, numbers
from score_hot_writes import phases, pressure, process_trial, row, timings
from score_process_pair import check_public
from verify_million import read_json

STOPPED = "background-write-interrupted-v1"
CONTENDED = "background-contention-attempts-v1"


def check_failures(reasons, failures, count, maximum):
    allowed = {"write/queue-wait", "write/pool-wait", "write/scope-lock", "write/transaction-lock"}
    check(reasons and set(reasons) <= allowed, "Unknown background failure")
    for part in reasons.values():
        check(numbers(part, ("count", "maxMs")) == part and part["count"] > 0,
              "Invalid failure bucket")
    check(sum(p["count"] for p in reasons.values()) == count and
          max(p["maxMs"] for p in reasons.values()) == maximum and
          reasons.get("write/transaction-lock", {}).get("count",0) ==
              failures["refresh"] + failures["append"], "Failure classification differs")


def failed_window(raw):
    events = [read_json(line) for line in raw.splitlines() if line.startswith(b"{")]
    check(len(events) == 1, "Require a single stopped write window")
    r = events[0]
    check(r["scenario"] == "writeHeavy" and r["c"] == 32 and not r["arrivalsOverloaded"]
          and r["scheduled"] == r["n"] and r["consumerErrors"] == 0
          and r["database"]["deadlocks"] == r["backlog"]["end"] == 0,
          "Mixed or unrelated cause")
    status = dict(ok=r["accepted"]+r["reads"], conflict409=0,
                  timeout=0, serverError=r["errors"], degraded=0)
    check(r["statuses"] == status and sum(status.values()) == r["n"], "Wrong error ledger")
    reasons = r["failureSummary"]
    limits = r["writePhases"]
    if set(reasons) == {"write/queue-wait"}:
        check(reasons["write/queue-wait"]["count"] == r["errors"], "Missing failure categories")
        summary = dict(legacyErrors=r["errors"])
    else:
        check_failures(reasons,limits["failures"],r["errors"],max(v["maxMs"] for v in reasons.values()))
        summary = dict(errors=r["errors"], reasons=reasons)
    return dict(completed=False, concurrency=32, requests=r["n"], reads=r["reads"],
                writes=r["writes"], accepted=r["accepted"], **summary,
                maxErrorMs=max(v["maxMs"] for v in reasons.values()), failures=limits["failures"],
                timings={k: limits[k] for k in ("admittedWait", "refresh", "append")},
                sha256=sha256(raw).hexdigest())


def check_stop(item):
    split = "reasons" in item
    check(split == ("errors" in item) and split != ("legacyErrors" in item),
          "Mixed failure protocols")
    field = "errors" if split else "legacyErrors"
    numbers(item, ("requests", "reads", "writes", "accepted", field, "maxErrorMs"))
    if split:
        check_failures(item["reasons"],item["failures"],item[field],item["maxErrorMs"])
    failures = numbers(item["failures"], ("admission", "refresh", "append"))
    check(item["completed"] is False and item["concurrency"] == 32
          and item["requests"] == item["reads"] + item["writes"]
          and item["accepted"] > 0 and item[field] > 0
          and item["writes"] - item["accepted"] == item[field] == sum(failures.values())
          and failures == item["failures"] and item["maxErrorMs"] > 0,
          "Incorrect failure phases or completion credit")
    admitted = item["writes"] - failures["admission"]
    # A failed refresh has no completion sample. The append timer is stopped
    # in finally, including when publication acquired a lock too late.
    timings(item["timings"]["admittedWait"], admitted)
    for k in ("refresh", "append"):
        timings(item["timings"][k], admitted - failures["refresh"])
    return digest(item["sha256"])


def check_prefix(report):
    check(report["kind"] == STOPPED and report["completed"] is False and len(report["prefix"]) == 2,
          "Not a stopped pair")
    revision = digest(report["revision"], 40)
    seen = {check_stop(report["failed"])}
    last = None
    for active, cell in zip((False, True), report["prefix"], strict=True):
        first = datetime.fromisoformat(cell["firstAt"])
        end = datetime.fromisoformat(cell["finishedAt"])
        check(cell["revision"] == revision and cell["coordinated"] is active
              and cell["concurrency"] == 8 and cell["reconcile"] is True
              and cell["warmupMs"] >= 119990 and cell["sampledMs"] >= 299990
              and first.tzinfo and end.tzinfo and (last is None or first >= last)
              and (end-first).total_seconds()*1000+10 >= cell["sampledMs"]+cell["warmupMs"]
              and cell["requests"] == cell["reads"]+cell["writes"]
              and isclose(cell["acceptedPerSecond"], cell["factsAccepted"]*1000/cell["sampledMs"])
              and digest(cell["raw"]) not in seen, "Invalid prefix cell")
        phases(dict(cell,writePhases=cell["phases"],assertions=dict(lostUpdates=cell["lostUpdates"])), active)
        timings(cell["readLatency"], cell["reads"])
        seen.add(cell["raw"])
        last = end
    return seen


def summarize_prefix(folder, first):
    cells = []
    for active, label in ((False,"direct"), (True,"queued")):
        raw = (folder/f"writes{first}-8-{label}.json").read_bytes()
        sample, env, start, end = row(raw, 8, active, background=True)
        if not active:
            environment = env
        check(env == environment, "Different test host")
        cells.append(dict(sample, firstAt=start.isoformat(), finishedAt=end.isoformat()))
    failure = (folder/f"writes{first}-32-queued.log").read_bytes()
    result = dict(kind=STOPPED, completed=False, prefix=cells, revision=cells[0]["revision"],
                  environment=environment, failed=failed_window(failure))
    check_prefix(result)
    return result


def failed_process(path):
    # The two direct writers can exit with byte-identical stack traces.
    # Use distinct attempts and file intervals, not copies of error messages.
    check(re.fullmatch(r"bg-direct[0-9]{1,8}\.log", path.name)
          and not path.with_suffix(".json").exists(), "Not an aborted direct writer")
    data = path.read_bytes()
    check(b"AppError:" in data and b"status: 409" in data and b"probe-process-writers.ts" in data
          and b"at async coordinateMemoryWrite" in data and b"at appendFact" in data,
          "Expected an uncaught direct writer conflict")
    meta = path.stat()
    return dict(attempt=int(path.stem[9:]), completed=False, status=409,
                openedMs=meta.st_ctime_ns//1000000, exitedMs=meta.st_mtime_ns//1000000,
                errorLog=sha256(data).hexdigest())


def check_processes(report, revision):
    digest(revision, 40)
    check(report["kind"] == CONTENDED and report["directComplete"] is False
          and len(report["direct"]) + len(report["stopped"]) == 3
          and len(report["ordered"]) == 3 and report["stopped"], "Wrong attempt counts")
    stamps, ids = [], set()
    for stop in report["stopped"]:
        numbers(stop, ("attempt", "openedMs", "exitedMs"))
        digest(stop["errorLog"])
        check(stop["completed"] is False and stop["status"] == 409 and
              stop["attempt"] not in ids and stop["openedMs"] < stop["exitedMs"] and
              (not stamps or stamps[-1] <= stop["openedMs"]), "Mixed or duplicate abort")
        ids.add(stop["attempt"])
        stamps.append(stop["exitedMs"])
    seen = set()
    for r, field, mode in [(report["fault"], "raw", None),
                           *((r,"sha256",False) for r in report["direct"]),
                           *((r,"sha256",True) for r in report["ordered"])]:
        check_public(r,field)
        encoded = json.dumps({k:v for k,v in r.items() if k != field}, allow_nan=False).encode()
        score = pressure if mode is None else process_trial
        check(r["revision"] == revision and r.get("ordered") is mode and
              score(encoded) == r and r[field] not in seen, "Wrong probe identity")
        seen.add(r[field])
    return seen


def summarize_processes(folder, fault, direct, ordered):
    result = dict(kind=CONTENDED, directComplete=False,
                  fault=pressure((folder/f"bg-fault{fault}.json").read_bytes()),
                  stopped=[], direct=[], ordered=[])
    for label, group, ids in (("direct","direct",direct), ("parallel","ordered",ordered)):
        for n in ids:
            p = folder/f"bg-{label}{n}.json"
            if group == "direct" and not p.exists():
                result["stopped"].append(failed_process(p.with_suffix(".log")))
            else:
                result[group].append(process_trial(p.read_bytes()))
    check_processes(result, result["fault"]["revision"])
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prefix", type=int)
    mode.add_argument("--probes", type=int, nargs=7, help="Fault, three direct, three coordinated IDs")
    parser.add_argument("--out", type=Path, required=True)
    a = parser.parse_args()
    result = (summarize_prefix(a.folder, a.prefix) if a.prefix is not None else
              summarize_processes(a.folder, a.probes[0], a.probes[1:4], a.probes[4:]))
    if a.out.exists():
        check(read_json(a.out.read_bytes()) == result, "Changed pressure evidence")
    else:
        with a.out.open("x", encoding="utf8") as f:
            json.dump(result,f,indent=2,allow_nan=False)
            f.write("\n")
    print("Verified", result["kind"])
