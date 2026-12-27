"""Compare fixed-time writes using actual admissions, completions and reconciliation."""
import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import re

from run_matrix import WRITE_PAIR, check_cell, compare_writes, jobs
from prepare_stale import require


def timings(stats, count):
    require(stats["count"] == count, "Different timing count")
    if not count:
        return
    require(all(type(stats[k]) in (int, float) and math.isfinite(stats[k])
                for k in ("meanMs", "p50Ms", "p95Ms", "p99Ms", "maxMs"))
            and 0 <= stats["meanMs"] <= stats["maxMs"]
            and 0 <= stats["p50Ms"] <= stats["p95Ms"] <= stats["p99Ms"] <= stats["maxMs"],
            "Impossible latency distribution")


def check_spans(stats, accepted):
    peak = stats["peakMs"]
    values = [*peak.values(), stats["loopDelayMaxMs"], stats["freeMiBMin"],
              stats["success"], stats["slow"]]
    require(set(stats) == {"peakMs", "loopDelayMaxMs", "freeMiBMin", "success", "slow"}
            and set(peak) == {"precheck","checkoutAndBegin","insert","projectionAndOutbox",
                              "commitAndNotify"}
            and all(type(v) is int and v >= 0 for v in values)
            and stats["slow"] <= stats["success"] == accepted, "Missing committed write spans")


def admission_failure(blob):
    """Verify a failed queue trial from stderr. Never give it completion credit."""
    lines = [json.loads(line) for line in blob.splitlines() if line.startswith(b"{")]
    require(len(lines) == 1, "Expected one failed cell")
    x = lines[0]
    t = x["writePhases"]
    n = x["errors"]
    cause = x["failureSummary"]["write/queue-wait"]
    require(x["scenario"] == "writeHeavy" and x["c"] in (8, 32)
            and type(n) is int and x["n"] > n > 0 and x["consumerErrors"] == 0
            and x["statuses"] == dict(ok=x["n"]-n, conflict409=0, timeout=0, serverError=n, degraded=0)
            and set(x["failureSummary"]) == {"write/queue-wait"} and cause["count"] == n
            and cause["maxMs"] >= 4900 and x["database"]["deadlocks"] == 0
            and t["failures"] == dict(admission=n, refresh=0, append=0), "Mixed or unrelated failure")
    admitted = t["admittedWait"]["count"]
    require(0 < admitted <= x["n"]-n, "Wrong admission count")
    for key in ("admittedWait","refresh","append"):
        timings(t[key], admitted)
    return dict(completed=False, concurrency=x["c"], requests=x["n"], admitted=admitted,
                admissionTimeouts=n, maxWaitMs=cause["maxMs"], deadlocks=0,
                maxRefreshMs=t["refresh"]["maxMs"], maxAppendMs=t["append"]["maxMs"],
                raw=sha256(blob).hexdigest())


def warmup_failure(blob):
    """A warmup interruption is diagnostic only and has no measured cell."""
    prefix = b"Error: Warmup failure: "
    lines = [json.loads(line[len(prefix):]) for line in blob.splitlines() if line.startswith(prefix)]
    require(len(lines) == 1 and not any(line.startswith(b"{") for line in blob.splitlines()),
            "Expected one aborted warmup")
    w = lines[0]
    t = w["writePhases"]
    check_spans(t["appendStats"], w["factsAccepted"])
    require(w["durationMs"] == 120000 and w["writes"] + w["reads"] == w["requests"]
            and w["writes"] == w["factsAccepted"] + w["statuses"]["serverError"]
            and not w["backlog"]["end"] and w["factsAccepted"] == t["admittedWait"]["count"],
            "Warmup accounting mismatch")
    report = admission_failure(json.dumps({**w, "scenario": "writeHeavy", "c": w["concurrency"],
                                          "n": w["requests"], "errors": w["statuses"]["serverError"]}).encode())
    return {**report, "warmupOnly":True, "raw":sha256(blob).hexdigest(),
            "appendStats":t["appendStats"], "writeLatency":w["writeLatency"]}


def recovery(blobs):
    """Match the aborted direct run with its subsequent local repair.

    The old logger didn't include a final backlog. Only report the later
    snapshot, never claim it was an in-window success or the sole cause.
    """
    lines = blobs[0].splitlines()
    entries = [json.loads(line) for line in lines if line.startswith(b"{")]
    require(len(entries) == 1 and b"Error: Measurement failed in writeHeavy at concurrency 8"
            in lines, "Need the actual failed measurement")
    trial, observed, fixed = entries[0], json.loads(blobs[1]), json.loads(blobs[2])
    statuses = trial["statuses"]
    require(trial["scenario"] == "writeHeavy" and trial["c"] == 8
            and statuses == dict(ok=trial["n"]-statuses["conflict409"],
                                 conflict409=statuses["conflict409"], timeout=0,
                                 serverError=0, degraded=0)
            and 0 < statuses["conflict409"] < trial["n"] and trial["errors"] == 0
            and trial["consumerErrors"] == trial["database"]["deadlocks"] == 0
            and not trial["failureSummary"], "Unexpected request errors")
    appends = trial["writePhases"]["appendStats"]
    check_spans(appends, appends["success"])
    require(fixed["kind"] == "aborted-load-recovery"
            and re.fullmatch("[a-f0-9]{40}", fixed["revision"])
            and 0 < fixed["pending"] == observed["pending"] < observed["total"]
            and 0 < appends["success"] <= min(statuses["ok"], observed["total"])
            and observed["total"] == fixed["watermark"] == fixed["total"]
            == fixed["pending"] + fixed["before"]
            and fixed["after"] == fixed["repeat"] == observed["errors"] == 0
            and observed["attempts"] == 1 and fixed["reconciled"] is True
            and 0 < observed["keys"] <= fixed["verifiedKeys"] and fixed["elapsedMs"] > 0,
            "Incomplete or mismatched recovery")
    return dict(completed=False, requests=trial["n"], accepted=appends["success"],
                statuses=statuses, pendingKeys=observed["keys"], observedAfterRun=True,
                raw=[sha256(b).hexdigest() for b in blobs],
                repair={k: fixed[k] for k in ("revision","pending","total","before","after",
                         "watermark","repeat","verifiedKeys","reconciled","elapsedMs")})


def process_trial(raw):
    p = json.loads(raw)
    ordered = p.get("ordered", False)
    require(type(ordered) is bool and re.fullmatch("[a-f0-9]{40}", p["revision"])
            and p["kind"] == "independent-writers-v1"
            and (p["workers"], p["lanes"], p["samples"]) == (4, 8, 16)
            and p["total"] == p["watermark"] == 512 and p["verifiedKeys"] == 32
            and p["initialRejected"] == 3 <= p["conflicts"]
            and p["invalidAcks"] == p["replayed"] == 0
            and len(p["consumers"]) == 2 and sum(p["consumers"]) == 512
            and all(type(x) is int and x>0 for x in p["consumers"])
            and type(p["elapsedMs"]) is int and p["elapsedMs"] > 0
            and 2 <= p["peakAttempts"] <= 32, "Incomplete process contention probe")
    if ordered:
        pressure = p["pressure"]
        pool = pressure["pool"]
        require(pressure["repair"] == dict(callers=8, completedOnce=1, preservedEdit=1, replayed=0)
                and pool["abandoned"] == 0 and pool["reacquired"] == 5 and 200 <= pool["waitMs"] < 2500
                and p["conflicts"] == 3 and p["peakAttempts"] == 2
                and pressure["recovered"] == 1 and pressure["expiredCalls"] == pressure["bad"] == 0
                and pressure["n"] == 2 and 0 <= pressure["independentMs"] < 4500
                and 4800 <= pressure["waitedMs"] < 9000, "Unsafe admission or lock failure")
    return {**p, "ordered":ordered, "sha256":sha256(raw).hexdigest()}


def process_trials(paths):
    rows = [process_trial(p.read_bytes()) for p in paths]
    require(len({r["sha256"] for r in rows}) == len(rows), "Repeated process probe")
    for ordered in (False,True):
        part = [r for r in rows if r["ordered"] == ordered]
        require(len(part)>=3 and len({r["revision"] for r in part})==1,
                "Need three full trials on each process build")
    return rows


def phases(m, queued):
    n = m["writes"]
    require(m["statuses"] == dict(ok=m["reads"] + m["factsAccepted"],
                                  conflict409=n-m["factsAccepted"],
                                  timeout=0, serverError=0, degraded=0)
            and not m["failureSummary"] and not m["consumerErrors"] and not m["taskAttempts"]
            and not m["assertions"]["lostUpdates"] and not m["backlog"]["end"],
            "Unexpected failure, silent write loss or backlog")
    if queued:
        require(n == m["factsAccepted"] > 0 and not m["retries409"],
                "Queued writers must re-read only after admission")
    t = m["writePhases"]
    if "appendStats" in t:
        check_spans(t["appendStats"], m["factsAccepted"])
    require(t["failures"] == {"admission": 0, "refresh": 0, "append": 0},
            "Unexpected stage failures")
    attempts = n+m["retries409"]
    timings(m["writeLatency"], n)
    timings(t["admittedWait"], n if queued else 0)
    for k in ("refresh", "append"):
        timings(t[k], attempts)
    if queued:
        measured = sum(t[k]["meanMs"] for k in ("refresh", "append", "admittedWait"))
        require(-.01 <= m["writeLatency"]["meanMs"]-measured < 30, "Impossible wait attribution")
    return t


def row(blob, clients, queued, *, background=False):
    data = json.loads(blob)
    start, end = check_cell(data, "writeHeavy", clients, coordinated=queued, background=background)
    panel = data["results"]["writeHeavy"]
    warm, m = panel["warmups"][0], panel["levels"][0]
    phases(warm, queued)
    t = phases(m, queued)
    fields = ("concurrency", "sampledMs", "requests", "reads", "writes", "factsAccepted",
              "statuses", "writeLatency", "readLatency", "consumerErrors", "retries409", "backlog",
              "failureSummary", "taskAttempts")
    out = {k: m[k] for k in fields}
    out.update(revision=data["revision"], raw=sha256(blob).hexdigest(), coordinated=queued,
               phases=t, acceptedPerSecond=1000*m["factsAccepted"]/m["sampledMs"],
               warmupRequests=warm["requests"], lostUpdates=m["assertions"]["lostUpdates"],
               reconcile=panel["reconcileOk"], warmupMs=warm["sampledMs"])
    return out, data["environment"], start, end


def pressure(blob):
    trial = json.loads(blob)
    failure = trial["failures"].get("write/queue-wait")
    require(trial["kind"] == "queue-wait-injection" and trial["concurrency"] == 32 and
            trial["abandoned"] == trial["wrong"] == 0 and
            trial["recoveredRevision"] == 2 and trial["events"] == trial["outbox"] == 3 and
            0 < trial["parallelMs"] < 5000 and set(trial["failures"]) == {"write/queue-wait"}
            and failure["count"] == 31 and 4900 <= failure["maxMs"] < 9000 and
            re.fullmatch("[0-9a-f]{40}", trial["revision"]), "Incomplete rejection or recovery")
    return dict(**trial, raw=sha256(blob).hexdigest())


def grade(root, trend, fault, pair=None, pair_root=None):
    rows, env, prev = [], None, None
    for n in trend:
        raw = (root / f"writes{n}-32-queued.json").read_bytes()
        result, environment, start, end = row(raw, 32, True)
        require(prev is None or (environment == env and start >= prev),
                "Mixed or overlapping writes")
        rows.append(result)
        env, prev = environment, end
    require(len({r["revision"] for r in rows}) == len(rows) >= 2, "Expected distinct revisions")
    output = dict(kind="isolated-hot-writes-v1", environment=env, vectors="mock",
                  external=False, phases=rows,
                  fault=pressure((root / f"queue-probe{fault}.json").read_bytes()))
    if pair is not None:
        blobs = [j[0].read_bytes() for j in jobs(pair_root or root, pair, True)]
        check = compare_writes(blobs)
        require(check["environment"] == env, "Different host")
        cells = [row(blob, c, flag)[0]
                 for blob, (c, flag) in zip(blobs, WRITE_PAIR, strict=True)]
        output.update(paired=cells)
    return output


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("fault", type=int)
    p.add_argument("trend", type=int, nargs="+")
    p.add_argument("--pair", type=int)
    p.add_argument("--pair-root", type=Path, help="Optional separate folder for the four original cells")
    p.add_argument("--failure-log", type=Path)
    p.add_argument("--warmup-log", type=Path)
    p.add_argument("--process-trials", nargs="+", type=Path)
    p.add_argument("--recovery", nargs=3, type=Path, metavar=("LOG", "LATER", "REPAIRED"))
    p.add_argument("--repeat-fault", type=Path)
    p.add_argument("--out", type=Path)
    a = p.parse_args()
    if a.pair_root is not None and a.pair is None:
        p.error("--pair-root requires --pair")
    data = grade(a.root, a.trend, a.fault, a.pair, a.pair_root)
    if a.failure_log:
        data["failedCell"] = admission_failure(a.failure_log.read_bytes())
    if a.warmup_log:
        data["failedWarmup"] = warmup_failure(a.warmup_log.read_bytes())
    if a.recovery:
        data["recovery"] = recovery([p.read_bytes() for p in a.recovery])
    if a.process_trials:
        data["processTrials"] = process_trials(a.process_trials)
    if a.repeat_fault:
        repeat = pressure(a.repeat_fault.read_bytes())
        require(a.pair and all(row["revision"] == repeat["revision"] for row in data["paired"])
                and data["fault"]["raw"] != repeat["raw"], "Expected a fresh paired fault probe")
        data["repeatFault"] = repeat
    if a.out:
        with a.out.open("x", encoding="utf8") as f:
            json.dump(data, f, indent=2, allow_nan=False)
            f.write("\n")
    print([(r["factsAccepted"],r["writeLatency"]["p95Ms"]) for r in data["phases"]])
