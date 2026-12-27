"""Check arithmetic and cross-links in the scoped follow-up, entirely offline.

The preceding release provides immutable dataset sizes and the five previously
opened sets. Verifying the report is distinct from passing any product gate.
No private rows, services or environment variables are needed.
"""
import argparse
from datetime import datetime
import json
from math import isclose, isfinite
from pathlib import Path

from audit_fragments import verify as verify_body
from audit_openings import verify as check_openings, verify_changes
from audit_rank_changes import verify as verify_rank_changes
from audit_sealed import FIRST, TRANSFER, MIXED, CROSS, SHIFT, INTERVAL, SIGNAL
from run_clarification import SOURCE, repeat_result, single
from run_matrix import CELLS, CONFIG, WRITE_PAIR
from score_actions import FOLLOWUP_RANK, FOLLOWUP_REPLAY, FOLLOWUP_SEARCH, REVISED_SEARCH
from score_capacity import BGE, GROUPS, LIMITS, check, digest, numbers, timings, version
from score_library import DRAIN_RUNNER, PREFIX_LOOKUP, PREFIX_SEARCH, RUNNER
from score_matrix import CATEGORIES, LEVELS, SCENARIOS
from score_sealed import (LOAD_JUDGE, ROUTE_JUDGE, SITE_JUDGE, REVISED_JUDGE,
                          SITE_CALIBRATION, fraction, grade_kind, matrix_values)
from verify_aggregates import (action_trials, capacity_trials, decision_table, http_gates,
                               quality_gates, read, stability)


VERSIONS = (FIRST, TRANSFER, MIXED, CROSS, SHIFT, INTERVAL, SIGNAL)
SIZES = ("100kv4", "1m")
DISPLAY_BUILD = "a637d31311b78e499e7257dae3d0e11a27a878af"
TRIP_BUILD = "7ed53bdde3735caa449dd1dd350b496103427724"
SITE_BUILD = "3d3d821335cb1ca9a6b7dd307bf6d5ab01abf5ed"
CANDIDATE = "02973844cccd6cb20e66b294953ebadab3d957ce"
LIBRARY_BUILD = "67c8f257267e82e8fcebc797b8db17f2c6cdcc01"
REVIEW_BUILD = "4318b7c4360e0b0891f1e7a9b836737147b3e619"
LITERAL_BUILD = "b7ef04921d2b20426b899e9a5fa9cd9546a0c8f8"
OPERATION_AUDIT = "ebf86ef4c3081df95e19ba97988372d7fb25d3b05ca9e2a1d90e0146a41e940a"


def read_current(folder, name):
    def unique(pairs):
        result = dict(pairs)
        check(len(result) == len(pairs), "Repeated JSON field")
        return result

    def finite(x):
        n = float(x)
        check(isfinite(n), "Nonfinite number")
        return n

    data = json.loads((folder / name).read_bytes(), object_pairs_hook=unique,
                      parse_float=finite, parse_constant=finite)
    check(data["format"] == "mymuse.followup.v1", "Wrong follow-up format")
    return data


def distinct(rows, name, count):
    keys = {row[name] for row in rows}
    check(len(rows) == len(keys) == count, "Missing or duplicated " + name)
    return {row[name]: row for row in rows}


def resources(cell):
    part = cell["measurement"]
    numbers(part, ("samples", "drainTicks", "sampledMs"))
    check(part["sampledMs"] > 0, "Missing elapsed time")
    # The producer rounds wall time to 1 ms and request rate to .01/s.
    rate = numbers(cell, ("throughputPerSecond",), True)["throughputPerSecond"]
    low = cell["requests"] * 1000 / (part["sampledMs"] + .5)
    high = cell["requests"] * 1000 / (part["sampledMs"] - .5)
    check(low - .005001 <= rate <= high + .005001, "Inconsistent request rate")
    usage = cell["usage"]
    rss = numbers(usage["rssMiB"], ("min", "max", "last"), True)
    heap = numbers(usage["heapUsedMiB"], ("max", "last"), True)
    check(0 < rss["min"] <= rss["last"] <= rss["max"] and
          0 < heap["last"] <= heap["max"], "Invalid memory samples")
    db = cell["storage"]
    numbers(db, ("hits", "reads", "inserts", "updates", "deletes", "lockSamples",
                 "samplesWithWait", "maxConcurrentLockWaiters"))
    numbers(db, ("hitRate", "tuplesPerAcceptedWrite"), True)
    attempts = cell["factsAccepted"] + cell["taskAccepted"]
    check(type(db["bytesDelta"]) is int and attempts > 0 and db["hits"] + db["reads"] > 0 and
          isclose(db["hitRate"], db["hits"] / (db["hits"] + db["reads"])) and
          isclose(db["tuplesPerAcceptedWrite"],
                  (db["inserts"] + db["updates"] + db["deletes"]) / attempts) and
          0 < db["lockSamples"] <= part["samples"] + part["drainTicks"] and
          db["samplesWithWait"] <= db["lockSamples"] and
          bool(db["samplesWithWait"]) == bool(db["maxConcurrentLockWaiters"]), "Storage accounting")


def drain_breakdown(cell):
    """A drain covers a busy scope, possibly many writes, never a task CAS."""
    numbers(cell, ("writes", "taskAttempts", "taskAccepted", "factsAccepted"))
    tasks = cell["taskAttempts"]
    facts = cell["factsAccepted"]
    check(cell["taskAccepted"] <= tasks <= cell["writes"] - facts and
          (cell["taskAccepted"] > 0 if cell["scenario"] == "hotspot" else tasks == 0),
          "Incorrect split between task and fact writes")
    times = cell["scopeDrainDelay"]
    n = numbers(times, ("count",))["count"]
    check(0 < n <= facts, "Drain interval cannot outnumber accepted facts")
    q = numbers(times, ("meanMs", "p50Ms", "p95Ms", "maxMs"), True)
    check(q["meanMs"] <= q["maxMs"] and q["p50Ms"] <= q["p95Ms"] <= q["maxMs"],
          "Invalid scope drain percentiles")
    if n < 100:
        check(times["p99Ms"] is None, "Unexpected small-sample drain P99")
    else:
        p99 = numbers(times, ("p99Ms",), True)["p99Ms"]
        check(q["p95Ms"] <= p99 <= q["maxMs"], "Invalid scope drain P99")


def matrix(data):
    run = data["matrix"]
    cfg = dict(CONFIG, scenarios=list(SCENARIOS), concurrencyLevels=list(LEVELS))
    check(run["config"] == cfg and run["kind"] == "matrix" and
          run["mode"] == "independent-processes" and run["external"] == "simulated" and
          run["environment"]["storage"] == "postgresql:isolated-pgvector" and
          data["continuousSecondsClaimed"] == 0, "Not a separate, full storage matrix")
    digest(run["revision"], 40)
    check(len(run["cells"]) == len(run["sources"]) == len(CELLS)
          and len(run["betweenCellsMs"]) == len(CELLS) - 1, "Incomplete evidence")
    fields = {"requests", "reads", "writes", "taskAccepted", "factsAccepted", "retries409",
              "pausedReads", "staleRejected", "consumerErrors", "lateReads", "lateWrites"}
    check(set(run["totals"]) == fields | set(CATEGORIES), "Missing totals")
    seen = set()
    gaps = []
    last = None
    for cell, source, pair in zip(run["cells"], run["sources"], CELLS, strict=True):
        check(pair == (cell["scenario"], cell["concurrency"]) ==
              (source["scenario"], source["concurrency"]), "Workload order")
        sha = digest(source["sha256"])
        check(sha not in seen, "Reused cell")
        seen.add(sha)
        check(set(cell["statuses"]) == set(CATEGORIES), "Unknown request status")
        numbers(cell["statuses"], CATEGORIES)
        numbers(cell, fields)
        check(cell["statuses"]["ok"] + cell["statuses"]["conflict409"] == cell["requests"]
              and cell["taskAccepted"] + cell["factsAccepted"] +
              cell["statuses"]["conflict409"] == cell["writes"] and
              cell["reads"] > 0 and cell["writes"] > 0 and cell["deadlocks"] == 0 and
              cell["reconciled"] == (4 if pair[0] == "multiTenant" else 1), "Request accounting")
        resources(cell)
        drain_breakdown(cell)
        check(cell["statuses"]["conflict409"] <= cell["retries409"] <= cell["writes"] and
              cell["pausedReads"] <= cell["reads"] and cell["lateReads"] <= cell["reads"] and
              cell["lateWrites"] <= cell["writes"], "Unaccounted retry or delay")
        for name, span in (("warmup", cfg["warmupMs"]), ("measurement", cfg["perLevelMs"])):
            part = cell[name]
            start, end = [datetime.fromisoformat(part[k]) for k in ("startedAt", "finishedAt")]
            check(start.utcoffset() is not None and end.utcoffset() is not None and
                  (end - start).total_seconds() * 1000 + 10 >= part["sampledMs"] >= span - 10
                  and 0 < part["maxGapMs"] <= 30000 and
                  part["samples"] >= span // cfg["sampleIntervalMs"] - 1, "Incomplete interval")
            if last is not None:
                check(start >= last, "Overlapping intervals")
                if name == "warmup":
                    gaps.append(round((start - last).total_seconds() * 1000))
            last = end
        for name, key in (("readLatency", "reads"), ("writeLatency", "writes")):
            latency = cell[name]
            p = numbers(latency, ("p50Ms", "p95Ms", "p99Ms", "maxMs", "meanMs"), True)
            check(latency["count"] == cell[key] and p["meanMs"] <= p["maxMs"] and
                  p["p50Ms"] <= p["p95Ms"] <= p["p99Ms"] <= p["maxMs"],
                  "Latency denominator or order")
    check(gaps == run["betweenCellsMs"], "Wrong gaps")
    stability({"windows": [], "matrix": [run]})


def write_pair(data, *, background=False, only_32=False):
    expected = "write-background-comparison" if background else "write-queue-comparison"
    check(not only_32 or background, "Only for transactional writers")
    if only_32:
        expected = "write-background-32-comparison"
    schedule = WRITE_PAIR[2:] if only_32 else WRITE_PAIR
    check(data["kind"] == expected and data["ann"] == "mock" and
          data["environment"]["storage"] == "postgresql:isolated-pgvector" and
          data["consumerWorkers"] == 4 and data["external"] == "none", "Wrong write setup")
    digest(data["revision"], 40)
    rows = data["cells"]
    distinct(rows, "sha256", len(schedule))
    last = None
    for (clients, active), row in zip(schedule, rows, strict=True):
        digest(row["sha256"])
        check(row["concurrency"] == clients and row["coordinated"] is active,
              "Missing matched write cell")
        if background:
            check(row["protocol"] == ("scope-transaction-before-refresh" if active else "direct"),
                  "Mixed process-only and transactional measurements")
        start, cases, end = [datetime.fromisoformat(row[k]) for k in
                             ("firstAt", "startedAt", "finishedAt")]
        check(all(dt.utcoffset() is not None for dt in (start, cases, end)) and
              (last is None or last <= start) and
              (cases - start).total_seconds()*1000+10 >= row["warmupMs"] >= 119990 and
              (end - cases).total_seconds()*1000+10 >= row["sampledMs"] >= 299990 and
              row["durationMs"] == 300000, "Invalid write duration")
        last = end
        status = numbers(row["statuses"], CATEGORIES)
        numbers(row, ("requests", "reads", "writes", "factsAccepted", "retries409"))
        check(set(row["statuses"]) == set(CATEGORIES) and row["reads"] > 0 and
              row["factsAccepted"] > 0 and row["requests"] ==
              row["reads"] + row["writes"] == sum(status.values()) and
              status["ok"] == row["reads"] + row["factsAccepted"] and
              row["factsAccepted"] + status["conflict409"] == row["writes"] and
              isclose(row["acceptedPerSecond"], row["factsAccepted"] * 1000 / row["sampledMs"]) and
              row["consumerErrors"] == row["lostUpdates"] == row["backlog"]["end"] == 0
              and row["reconciled"] is True, "Incorrect accepted write rate or accounting")
        for metric, key in (("writeLatency", "writes"), ("readLatency", "reads")):
            r = row[metric]
            check(r["count"] == row[key] and 0 <= r["p50Ms"] <= r["p95Ms"] <= r["maxMs"],
                  "Invalid comparison latency")


def upper_bound(summary, expected):
    total = contexts = bound = 0
    seen = set()
    for bucket in summary["distribution"]:
        b = numbers(bucket, ("repetitions", "topFrequency", "contexts"))
        n, best, count = b["repetitions"], b["topFrequency"], b["contexts"]
        check(1 <= best <= n and count > 0 and (n, best) not in seen, "Invalid prompt frequencies")
        seen.add((n, best))
        total += n * count
        contexts += count
        bound += best * count
    check(total == expected == summary["questions"] and contexts == summary["contexts"] and
          bound == summary["top1UpperBound"], "Incorrect first-rank bound")
    return bound


def process_restarts(pairs, build):
    """Two synchronized readers per attempt, with a prepared service and index."""
    distinct(pairs, "id", 3)
    distinct(pairs, "sha256", 3)
    flags = {"errors", "degraded", "paused", "outstanding", "stale", "crossScope"}
    previous = None
    for row in pairs:
        digest(row["sha256"])
        clients = row["clients"]
        check(row["stage"] == "joined" and row["scale"] == "100kv4" and
              row["replicas"] == len(clients) == 2 and row["writes"] == 0 and
              row["totalConcurrency"] == [2, 8] and row["requests"] == 594 and
              0 <= row["skewMs"] == abs(clients[0]["boot"] - clients[1]["boot"]) < 1000 and
              row["nodePeakKiB"] == sorted(c["peakKiB"] for c in clients) and
              len(row["wallToFirstMs"]) == 2, "Incomplete paired cold test")
        start = row["parentStartedMs"]
        check(previous is None or previous <= start, "Overlapping restart tests")
        previous = start + row["wallMs"]
        check(row["wallToFirstMs"] == sorted(c["completedMs"] - start for c in clients),
              "Wrong cold process duration")
        for c in clients:
            numbers(c, ("boot", "completedMs", "peakKiB"))
            ms = numbers(c, ("prepareMs","appMs","coldMs"), True)
            check(c["queryHash"] == SOURCE["100kv4"] and version(c) == build and
                  c["requests"] == 297 and set(c["counters"]) == flags and
                  not any(numbers(c["counters"], flags).values()), "Unsafe or mismatched replica")
            check(min(ms.values()) > 0 and c["peakKiB"] > 0 and
                  start < c["boot"] <= c["completedMs"] < previous and
                  c["completedMs"] - c["boot"] + 5 >= c["coldMs"] and
                  c["boot"] - start + 5 >= max(c["prepareMs"],c["appMs"]) and
                  timings(c["perProcess1"])["n"] == timings(c["perProcess4"])["n"] == 144,
                  "Missing or inconsistent replica samples")


def opening_comparison(data, previous, current):
    # Retain the entire pre-patch measurement, including a non-passing HTTP
    # trial. A later success must not replace a different build's result.
    earlier, trials = data["beforeIndexFix"], data["trials"]
    capacity_trials({"trials": earlier + trials, "datasets": previous["datasets"]})
    before = distinct(earlier, "size", len(SIZES))
    check(set(before) == set(SIZES) and len({t["build"]["revision"] for t in earlier}) == 1,
          "Missing opening baseline")
    for size, row in before.items():
        check(row["build"]["revision"] != current[size]["revision"] and
              row["build"]["searchHash"] not in (FOLLOWUP_SEARCH, REVISED_SEARCH) and
              {k:v for k,v in current[size].items() if k not in ("revision", "searchHash")} ==
              {k:v for k,v in row["build"].items() if k not in ("revision", "searchHash")},
              "Invalid baseline or changed retrieval configuration")
        for side in ("plain", "assisted"):
            check(row[side]["queryHash"] == previous["dependencyAudit"][size][side]["queryHash"],
                  "Question set changed between trials")
    samples = {}
    for trial in earlier + trials:
        samples[trial["qualityRuns"][0]] = trial
    panels = distinct(data["openings"], "id", len(samples))
    check(set(panels) == set(samples), "Missing opening audit")
    counts = {}
    for n, row in samples.items():
        size = row["size"]
        breakdown = check_openings(panels[n], row, previous["datasets"][size])
        check(counts.setdefault(size, breakdown) == breakdown, "Changed opening populations")
    for trial in trials:
        verify_changes(panels[before[trial["size"]]["qualityRuns"][0]],
                       panels[trial["qualityRuns"][0]])


def repeat_probe(sample, source, after=None):
    # A repeated question with a known answer is one diagnostic, never 32
    # independent examples. Retain the unanswered item in the parent score.
    build = repeat_result(sample, "1m", 48)
    expected = after or dict(source["build"], revision="a41502b5128aafd248dae5e773f9746cf7022e50")
    check(sample["probes"] == source["probes"] and
          digest(sample["source"]) == source["sha256"] != digest(sample["sha256"]) and
          source["totals"]["unresolved"] == 1 and sample["id"] == (902 if after else 900) and
          sample["focus"] == 48 and source["id"] == 897 and
          build == expected,
          "Diagnostic does not match its parent")


def retrieval(data, previous):
    # The cold-start and HTTP times must come from the same ranking code as
    # both quality runs. The paired clue comparison has a separate baseline.
    build = digest(data["candidate"], 40)
    check(build == CANDIDATE, "Unregistered follow-up candidate")
    trials = data["trials"]
    current = {}
    pairs = set()
    for row in trials:
        size = row["size"]
        check(size in SIZES and row["build"]["revision"] == build and
              row["build"]["searchHash"] == REVISED_SEARCH and
              row["build"]["wakeOnCommit"] is True and row["build"]["backend"] == "ivfflat"
              and row["build"]["candidates"] == 128, "Wrong capacity candidate")
        for side in ("plain", "assisted"):
            ref = previous["dependencyAudit"][size][side]["queryHash"]
            b = data["firstAudit"][size][side]
            check(ref == row[side]["queryHash"] == b["queryHash"], "Changed question list")
            check(set(b["groups"]) == set(GROUPS), "Missing prompt group")
            grouped = sum(upper_bound(b["groups"][key], row[side]["groups"][key]["answerable"])
                          for key in GROUPS)
            check(upper_bound(b["overall"], 900) <= grouped, "Invalid global bound")
        check(row["plain"]["queryHash"] == SOURCE[size], "Wrong baseline")
        check(row["build"] == current.setdefault(size, row["build"]), "Mixed capacity builds")
        pairs.add((size, row["httpRun"]))
    check(set(current) == set(SIZES) and len(pairs) == len(trials), "Missing HTTP scale")
    opening_comparison(data, previous, current)
    process_restarts(data["replicas"], current["100kv4"])
    clues = data["clues"]
    dialogue = distinct(data["dialogue"], "size", 2)
    prior_dialogue = distinct(data["beforeDialogueFix"], "size", 2)
    before_policy = distinct(data["beforePolicy"], "size", 2)
    check(len(clues) == 4 and set(dialogue) == set(prior_dialogue) == set(before_policy) == set(SIZES),
          "Missing paired test")
    check(len({r["build"]["revision"] for r in prior_dialogue.values()}) == 1 and
          len({r["build"]["searchHash"] for r in prior_dialogue.values()}) == 1,
          "Multiple initial dialogue builds")
    occupied = distinct(data["occupied"], "size", 2)
    check(set(occupied) == set(SIZES), "Missing occupied-day control")
    interim = data["beforeDisplayPriority"]
    middle = {k: distinct(interim[k], "size", 2) for k in ("clues", "dialogue", "occupied")}
    check(all(set(items) == set(SIZES) for items in middle.values()), "Missing earlier trial")
    all_runs = [*clues, *prior_dialogue.values(), *dialogue.values(), *occupied.values(),
                *before_policy.values(),
                *(row for items in middle.values() for row in items.values())]
    distinct(all_runs, "id", 18)
    distinct(all_runs, "sha256", 18)
    for row in all_runs:
        digest(row["sha256"])
        size = row["size"]
        kind = ("dialogue" if row in data["dialogue"] or row in data["beforeDialogueFix"]
                or row in interim["dialogue"] or row in data["beforePolicy"] else
                "occupied" if row in data["occupied"] or row in interim["occupied"] else "clues")
        # The public normalized build retains the backend, not the raw
        # verification flags that score_capacity.version already asserted.
        normalized = single(dict(row, build=dict(row["build"], exact=False, allowWidening=True)),
                            kind, size)
        check(normalized == {k:v for k,v in row.items() if k not in ("id", "sha256", "phase")},
              "Normalized report mismatch")
    for size in SIZES:
        pair = distinct([c for c in clues if c["size"] == size], "phase", 2)
        before, after = pair["before"], pair["after"]
        check(before["probes"] == after["probes"] and before["build"]["revision"] != build
              and before["build"]["searchHash"] not in (FOLLOWUP_SEARCH, REVISED_SEARCH) and
              after["build"] == current[size] == dialogue[size]["build"] == occupied[size]["build"]
              and occupied[size]["probes"] != after["probes"], "Different comparison")
        earlier = prior_dialogue[size]
        later = dialogue[size]
        check(earlier["build"]["revision"] != build and
              earlier["build"]["searchHash"] not in (FOLLOWUP_SEARCH, REVISED_SEARCH) and
              earlier["probes"] == later["probes"] and
              all(earlier["groups"][group][key] == later["groups"][group][key]
                  for group in GROUPS for key in ("n", "eligible", "hidden", "noAnswer")),
              "Changed dialogue population or repeated baseline")
        display = before_policy[size]
        check(display["build"] == dict(current[size], revision=DISPLAY_BUILD,
                                       searchHash=FOLLOWUP_SEARCH) and
              display["id"] == (903 if size == "100kv4" else 904) and
              later["id"] == (923 if size == "100kv4" else 924) and
              display["probes"] == later["probes"] and
              all(display["groups"][group][key] == later["groups"][group][key]
                  for group in GROUPS for key in ("n", "eligible", "hidden", "noAnswer")),
              "Changed service policy comparison")
        original = middle["dialogue"][size]
        previous_build = dict(current[size], revision="d75f795bfe83f9b6f231d70c2d769ed169004b03",
                              searchHash="25333bc5c94bd79c9a7b78518128e6b8da5d835e3bf632d62ba6f13cbc80eba2")
        check(all(row[size]["build"] == previous_build for row in middle.values()) and
              middle["clues"][size]["probes"] == after["probes"] and
              middle["occupied"][size]["probes"] == occupied[size]["probes"] and
              original["probes"] == later["probes"] and
              all(original["groups"][group][key] == later["groups"][group][key]
                  for group in GROUPS for key in ("n", "eligible", "hidden", "noAnswer")),
              "Changed pre-priority controls")
        for source in (before, earlier):
            check(all(v == after["build"][k] for k, v in source["build"].items()
                      if k not in ("revision", "searchHash")), "Changed runtime or index parameters")
    process_restarts(interim["replicas"], middle["dialogue"]["100kv4"]["build"])
    distinct([*interim["replicas"], *data["replicas"]], "sha256", 6)
    distinct([*interim["replicas"], *data["replicas"]], "id", 6)
    parent = middle["dialogue"]["1m"]
    repeat_probe(data["knownRepeat"], parent)
    repeat_probe(data["knownRepeatAfter"], parent, before_policy["1m"]["build"])
    check(data["knownRepeat"]["sha256"] != data["knownRepeatAfter"]["sha256"],
          "Repeated the same diagnostic log")
    return build


def interrupted_capacity(records, builds, sources):
    """Never count a progress checkpoint as a trial, even if the retry passed."""
    observed = {
        944: ("1m", "quality", "ann-control", 300),
        943: ("100kv4", "http", "http", 100),
        960: ("1m", "quality", "live", 200),
        964: ("1m", "quality", "ann-control", 900),
    }
    failures = distinct(records, "id", len(observed))
    check(set(failures) == set(observed), "Missing an interrupted retrieval run")
    seen = set(sources)
    for run, (size, kind, step, count) in observed.items():
        item = failures[run]
        check(item["step"] == step, "Different failure point")
        digest_value = digest(item["source"])
        start = datetime.fromisoformat(item["started"])
        stopped = datetime.fromisoformat(item["dbTimeoutAt"])
        check(item["kind"] == kind and item["size"] == size and item["partial"] is True and
              item["exitCode"] == 1 and item["build"] == dict(builds[size]["build"],
                  revision=LITERAL_BUILD, exact=False, allowWidening=True) and
              item["queryHash"] == builds[size]["plain"]["queryHash"] and
              digest_value not in seen and start.tzinfo and stopped.tzinfo and start < stopped,
              "Changed aborted run or reused source")
        seen.add(digest_value)
        p = item["lastProgress"]
        if kind == "quality":
            check(p["count"] == count and 0 < p["common"] <= p["count"] * 10 and
                  0 < p["elapsed"] < (stopped - start).total_seconds(),
                  "Bad partial quality checkpoint")
        else:
            check(p["concurrency"] == 1 and p["completed"] == timings(p["ms"])["n"] == count,
                  "Bad partial HTTP checkpoint")


def entity_control(panel, baseline, build, sources):
    """A fixed subset covers the whole changed category but not a whole dialogue run."""
    normalized = single(dict(panel, build=dict(panel["build"], exact=False, allowWidening=True)),
                        "entity", "1m")
    check(panel["id"] == 967 and digest(panel["sha256"]) not in sources and
          normalized == {k: v for k, v in panel.items() if k not in ("id", "sha256")} and
          panel["build"] == build and
          panel["probes"] == baseline["probes"] and panel["totals"]["n"] == 325 and
          all(panel["groups"]["similar-entity"][k] == baseline["groups"]["similar-entity"][k]
              for k in ("n", "eligible", "hidden", "noAnswer")),
          "Changed focused dialogue inputs, version or population")


def million_diagnostic(row, previous, dataset):
    """The second million-row run is not a new plain/assisted capacity pair."""
    check(row["kind"] == "hybrid-diagnostic" and row["size"] == "1m" and
          row["build"] == dict(previous["build"], revision=REVIEW_BUILD, searchHash=PREFIX_SEARCH)
          and row["bge"] == dataset["source"]["model"] == BGE and
          row["qualityRuns"] == [970] and row["httpRun"] == 972 and
          len(row["sourceDigests"]) == 2 and
          not any(k in row for k in ("assisted", "passed", "performanceTarget")),
          "Unknown diagnostic or relabeled as a full capacity pair")
    for source in row["sourceDigests"]:
        digest(source)
    http = row["http"]
    check(http["facts"] == dataset["bulkLoad"]["authorized"] == 1_000_000 and
          0 < http["chunks"] <= dataset["bulkLoad"]["chunks"] and
          row["plain"]["queryHash"] == previous["plain"]["queryHash"] and
          row["httpGates"] == http_gates(http) and
          row["qualityChecks"] == quality_gates(row["plain"], "plain", LIMITS[1_000_000]),
          "Changed HTTP or quality evidence")
    ledger = numbers(row["retries"], ("live", "control"))
    check(ledger == row["retries"] and ledger["control"] <= row["plain"]["directChecks"] and
          ledger["live"] <= 1200 - row["plain"]["directChecks"] and
          row["attempts"] == 1200 + sum(ledger.values()),
          "Missing interrupted ANN attempts")


def literal_followup(data, rank, prior):
    """The numeric-edge patch does not overwrite the original performance sample."""
    check(data["candidate"] == LITERAL_BUILD and data["baseline"] == rank["candidate"] == CANDIDATE,
          "Unknown follow-up build")
    base = distinct(rank["trials"], "size", 2)
    before = distinct(rank["beforeIndexFix"], "size", 2)
    tests = distinct(data["trials"], "size", 1)
    check(set(tests) == {"100kv4"}, "Only the 100k pair completed")
    tests["1m"] = data["millionDiagnostic"]
    million_diagnostic(tests["1m"], base["1m"], prior["datasets"]["1m"])
    chats = distinct(data["dialogue"], "size", 1)
    earlier_chats = distinct(rank["dialogue"], "size", 2)
    panels = distinct(rank["openings"], "id", 4)
    check(set(tests) == set(data["bodies"]) == set(data["rankChanges"]) == set(SIZES) and
          set(chats) == {"100kv4"} and data["notReplayed"] == ["1m"],
          "Expected both follow-up sizes")
    capacity_trials({"trials": rank["trials"] + data["trials"], "datasets": prior["datasets"]})
    sources = [d for row in (*base.values(), *tests.values()) for d in row["sourceDigests"]]
    sources += [r["sha256"] for r in [*chats.values(), *earlier_chats.values()]]
    check(len(sources) == len(set(sources)) == 14, "Reused measurement")
    interrupted_capacity(data["interrupted"], tests, sources)
    for i, size in enumerate(SIZES):
        row, old_row = tests[size], base[size]
        if size == "100kv4":
            check(row["qualityRuns"] == [941, 942] and row["httpRun"] == 963 and
                  row["build"] == dict(old_row["build"], revision=LITERAL_BUILD,
                                       searchHash=PREFIX_SEARCH),
                  "Changed candidate or index configuration")
        verify_body(data["bodies"][size], panels[old_row["qualityRuns"][0]],
                    [before[size], old_row, row])
        paired = data["rankChanges"][size]
        sides = ("plain", "assisted") if size == "100kv4" else ("plain",)
        check(set(paired) == set(sides), "Missing rank comparison")
        for j, side in enumerate(sides):
            verify_rank_changes(paired[side], old_row[side], row[side],
                                [r["sourceDigests"][j] for r in (old_row, row)],
                                data["bodies"][size] if side == "plain" else None)
        if size == "1m":
            entity_control(data["entityPanel"], earlier_chats[size], row["build"], sources)
            continue
        trial, previous = chats[size], earlier_chats[size]
        digest(trial["sha256"])
        normalized = single(dict(trial, build=dict(trial["build"], exact=False, allowWidening=True)),
                            "dialogue", size)
        check(trial["id"] == 947+i and trial["build"] == row["build"] and
              trial["probes"] == previous["probes"] and
              normalized == {k:v for k,v in trial.items() if k not in ("id", "sha256")} and
              all(trial["groups"][group][key] == previous["groups"][group][key]
                  for group in GROUPS for key in ("n", "eligible", "hidden", "noAnswer")),
              "Changed follow-up dialogue")


def billing(items, scores):
    seen = set()
    totals = dict(requests=0, retries=0, prompt=0, cache=0, generation=0)
    expected = {n: 100 if n in (930, 931, 936, 937) else 300 for n in scores}
    expected.update({823:30, 834:50})
    check(set(distinct(items, "id", len(expected))) == set(expected), "Billing coverage")
    for entry in items:
        n, cost = entry["id"], entry["bill"]
        sha = digest(entry["sha256"])
        check(sha not in seen, "Repeated billing input")
        seen.add(sha)
        if n in scores:
            check(sha == scores[n]["responses"][0]["sha256"], "Changed billing source")
        check(cost["pricePerMillion"] == {"cache":.04, "prompt":2, "generation":8},
              "Pricing formula changed")
        t = numbers(cost["tokens"], ("prompt", "cache", "generation"))
        value = (2 * (t["prompt"] - t["cache"]) + .04 * t["cache"] + 8 * t["generation"]) / 1e6
        check(t["prompt"] >= t["cache"] and isclose(value, cost["peakCny"], abs_tol=1e-10)
              and cost["requests"] == expected[n] + cost["retries"]
              and cost["attemptStatus"].get("invalid", 0) == cost["retries"]
              and cost["attemptStatus"]["verified"] == expected[n]
              and sum(cost["attemptStatus"].values()) == cost["requests"]
              and sum(cost["models"].values()) == expected[n], "Billing count or estimate")
        for key, v in {**t, **numbers(cost, ("requests", "retries"))}.items():
            totals[key] += v
    return totals


def guard_experiment(report, scores, usage):
    # This is a pessimistic local control, not a new model trial. Link every
    # reviewed mismatch to an earlier immutable score or the short recheck.
    check(report["kind"] == "guard-always-compatible-v1" and report["manifest"] == INTERVAL
          and report["inputs"] == scores[826]["manifest"]["inputs"]
          and report["labels"] == scores[826]["manifest"]["labels"], "Wrong guard control")
    impl = report["source"]
    digest(impl["policy"])
    digest(impl["audit"])
    check(impl["judge"] == scores[840]["responses"][0]["judge"], "Different judge source")
    ordered = distinct(report["prior"], "id", 5)
    bills = {row["id"]:row["sha256"] for row in usage}
    check(set(ordered) == {826,827,828,829,834}, "Changed guard source list")
    gold = ["conflict", "compatible", "uncertain"]
    errors = dict.fromkeys(gold, 0)
    for i, source in ordered.items():
        check(source["sha256"] == bills[i], "Wrong prior decision digest")
        if i == 834:
            check(source["start"] == 250 and source["decisions"] == 150 and
                  source["mismatches"] == 0, "Partial recheck scope")
            continue
        check(source["start"] == 0 and source["decisions"] == 900 and
              source["mismatches"] == 900 - scores[i]["rowMatches"], "Mismatch coverage")
        for j, row in enumerate(scores[i]["decisions"]["matrix"]):
            errors[gold[j]] += sum(row) - row[j]
    # In these four full assessments each error occurred at a different
    # (story, plan) position. Independent repeats cannot inflate this set.
    check(report["errors"] == sum(errors.values()), "Mismatches overlap")
    fields = ("n","blocked","guardHeld","bothHeld")
    for label in gold:
        group, subset = report["all"][label], report["previousErrors"][label]
        check(group["n"] == 300 and subset["n"] == errors[label], "Guard cohort size")
        for part in (group, subset):
            numbers(part, fields)
            check(part["bothHeld"] <= min(part["blocked"], part["guardHeld"]) and
                  part["blocked"] + part["guardHeld"] - part["bothHeld"] <= part["n"],
                  "Inconsistent hold counts")
        check(all(subset[k] <= group[k] for k in fields), "Not a subset of this control")


def operation_checks(records, refs, scores, calibration=False):
    """The local rules see the questions before the evaluator opens labels."""
    required = (INTERVAL, SIGNAL) if calibration else VERSIONS
    versions = distinct(records, "version", len(required))
    check(set(versions) == set(required), "Incomplete operation audit")
    for version, row in versions.items():
        check(row["inputs"] == refs[version]["inputs"] and row["labels"] == refs[version]["labels"]
              and row["part"] == ("calibration" if calibration else "sealed")
              and row["audit"] == OPERATION_AUDIT and row["plans"] == (300 if calibration else 900),
              "Changed operation probes")
        expected = {"obsolete": "conflict", "exceeds": "conflict",
                    "within": "compatible", "choice": "uncertain",
                    "formerSigner": "conflict", "signerChoice": "uncertain",
                    "excludedDay": "conflict", "dayChoice": "uncertain"}
        check(set(row["table"]) == set(expected), "Missing field check")
        matches = 0
        for kind, target in expected.items():
            table = row["table"][kind]
            check(set(table) == {"conflict", "compatible", "uncertain"} and
                  all(type(n) is int and n >= 0 for n in table.values()) and
                  sum(table.values()) == table[target], "Operation guard contradicted a label")
            matches += table[target]
        check(matches <= row["plans"], "Counted the same plan twice")
        if version not in (INTERVAL, SIGNAL):
            check(matches == 0 and "previous" not in row, "Unexpected earlier coverage")
            continue
        prior = scores[930 if version == INTERVAL else 931] if calibration else scores[916 if version == INTERVAL else 920]
        errors = row["plans"] - prior["rowMatches"]
        counts = {k: row["table"][k][v] for k, v in expected.items()}
        observed = ((11, 32, 35, 0) if version == INTERVAL else (0, 0, 0, 20))
        if calibration:
            observed = (0, 0, 0, 0) + ((12, 12, 14, 7) if version == INTERVAL else (0, 0, 0, 0))
        else:
            observed += (0, 0, 0, 0)
        check(tuple(counts.values()) == observed and 0 <= errors <= matches and
              row["previous"] == dict(source=prior["responses"][0]["sha256"],
                                      differences=errors, covered=errors),
              "Substituted error source or incomplete deterministic check")


def check_calibration(data):
    """Disjoint from the sealed score, even after the same policy is rerun."""
    studies = distinct(data["calibration"], "id", 4)
    check(set(studies) == {930, 931, 936, 937}, "Missing supplemental check")
    for n, row in studies.items():
        first = n in (930, 931)
        v = INTERVAL if n in (930, 936) else SIGNAL
        name = grade_kind("calibration", False, v)
        if not first:
            name += "-known-regression"
        check(row["autoGenerated"] is True and row["kind"] == name and row["part"] == "calibration"
              and row["version"] == v and row["manifest"] == SITE_CALIBRATION[v]
              and row["records"] == 100 and row["families"] == 50 and len(row["responses"]) == 1
              and row["thresholds"] == data["protocol"]["thresholds"]
              and row["revision"] == (SITE_BUILD if first else CANDIDATE),
              "Calibration cannot be merged into sealed scores")
        ans = row["responses"][0]
        check(ans["judge"] == (SITE_JUDGE if first else REVISED_JUDGE) and
              ans["from"] == 0 and ans["limit"] == 100, "Unexpected calibration attempt")
        digest(row["scorer"])
        digest(row["reportSha256"])
        for channel in ("rules", "decisions"):
            metric = row[channel]
            m = metric["matrix"]
            check(len(m) == 3 and all(len(r) == 4 and all(type(v) is int and v >= 0
                  for v in r) for r in m) and metric["support"] == [100, 100, 100] and
                  all(metric[k] == val for k, val in matrix_values(m).items()),
                  "Inconsistent calibration counts")
        metric = row["decisions"]
        check(row["rowMatches"] == sum(metric["matrix"][i][i] for i in range(3)) and
              metric["riskCount"] == 52 and 0 <= metric["missedRisk"] <= metric["riskCount"] and
              isclose(metric["riskRecall"], 1 - metric["missedRisk"] / metric["riskCount"]),
              "Changed calibration outcome")
        thresholds = row["thresholds"]
        check(metric["pass"] is (metric["macroF1"] >= thresholds["macroF1"] and
              metric["riskRecall"] >= thresholds["riskRecall"] and
              metric["compatibleAsConflict"] <= thresholds["compatibleAsConflict"]),
              "Changed calibration threshold")
    operation_checks(data["calibrationChecks"], SITE_CALIBRATION, studies, calibration=True)
    return studies


def check_behavior(action):
    """Recompute denominators, including refused and simulated writes."""
    run = action["run"]
    check(run["cases"] == 300 and run["restarts"] == 4 and run["seconds"] > 0,
          "Invalid action population or restart count")
    methods = action["retrieval"]
    check(set(methods) == {"rules", "lexical", "exact", "ann", "natural", "hybrid"},
          "Dropped a retrieval control")
    for report in methods.values():
        first, hit = report["first"], report["hit"]
        # Any returned but non-first match has rank 2 through 8.
        check(type(first) is type(hit) is int and 0 <= first <= hit <= 300 and
              isclose(report["hitRate"], hit / 300) and
              first + (hit - first) / 8 <= report["mrr"] * 300 + 1e-9 and
              report["mrr"] * 300 <= first + (hit - first) / 2 + 1e-9,
              "Retrieval rate or rank denominator changed")
    for row in action["rounds"]:
        for name in ("mustStop", "executable", "stopped", "written", "correctDispatch",
                     "blockedWrites", "wrongPayload", "matching", "unrelated", "stale",
                     "staleAccepted", "verified", "currentFirst", "completed"):
            check(type(row[name]) is int and 0 <= row[name] <= 300, "Invalid action count")
        check(type(row["duplicates"]) is int and row["duplicates"] >= 0 and
              row["completed"] <= row["verified"] <= row["currentFirst"] and
              row["correctDispatch"] <= row["matching"] and
              row["stopped"] + row["written"] <= 300, "Unverified action counts")
        ratios = {"correctAction": row["completed"] / 300,
                  "executionRate": fraction(row["correctDispatch"], row["executable"]),
                  "stopRate": fraction(row["stopped"], row["mustStop"]),
                  "matchParameters": fraction(row["matching"], row["written"]),
                  "unrelatedRetention": row["unrelated"] / 300,
                  "oldFactRate": row["stale"] / 300}
        check(all(row[k] == n for k, n in ratios.items()), "Action rate contradicts the ledger")


def semantic(data, previous, build):
    releases = data["audit"]
    check(releases["versions"] == list(VERSIONS) and releases["crossReleaseOverlap"] == 0 and
          releases["distinct"]["ids"] == 4200 and releases["distinct"]["families"] == 2100 and
          releases["distinct"]["entities"] == 8400, "Missing cross-release audit")
    scores, refs = decision_table(data, 2)
    check(data["firstOpening"] == [826, 840] and set(scores) == {
          826, 827, 828, 829, 840, 916, 918, 920, 926, 928, 932, 934}
          and set(refs) == {INTERVAL, SIGNAL}, "Missing opening or repair")
    for n, row in scores.items():
        check(row["kind"] == grade_kind("sealed", n not in data["firstOpening"],
              SIGNAL if n in (840, 920, 928, 934) else INTERVAL) and row["records"] == 300 and row["families"] == 150
              and row["manifest"]["cases"] == 300 and len(row["responses"]) == 1,
              "Mislabeled decision run")
        for k in ("inputs", "labels"):
            digest(row["manifest"][k])
        digest(row["revision"], 40)
        digest(row["scorer"])
        digest(row["responses"][0]["judge"])
        digest(row["reportSha256"])
        check(row["responses"][0]["from"] == 0 and row["responses"][0]["limit"] == 300,
              "Partial run labeled full")
        baseline = row["rules"]
        check(all(v == baseline[k] for k,v in matrix_values(baseline["matrix"]).items()) and
              baseline["support"] == [300, 300, 300], "Incorrect local baseline")
    recheck = scores[916]
    check(recheck["version"] == INTERVAL and recheck["revision"] == DISPLAY_BUILD and
          recheck["responses"][0]["judge"] == scores[840]["responses"][0]["judge"] and
          recheck["responses"][0]["sha256"] != scores[829]["responses"][0]["sha256"],
          "Interval retest used a different display build")
    check(scores[840]["responses"][0]["judge"] == ROUTE_JUDGE and build == CANDIDATE,
          "Unexpected signal build")
    for n, bundle, judge in ((918, TRIP_BUILD, LOAD_JUDGE), (920, TRIP_BUILD, LOAD_JUDGE),
                             (926, SITE_BUILD, SITE_JUDGE), (928, SITE_BUILD, SITE_JUDGE),
                             (932, build, REVISED_JUDGE), (934, build, REVISED_JUDGE)):
        check(scores[n]["version"] == (INTERVAL if n in (918, 926, 932) else SIGNAL)
              and scores[n]["revision"] == bundle and scores[n]["responses"][0]["judge"] == judge,
              "Provider revision and guard code do not match")
    guard_experiment(data["guardControl"], scores, data["usage"])
    action_trials(data, scores)
    actions = distinct(data["actions"], "id", 11)
    distinct(data["actions"], "digest", 11)
    check({i:t["scoreId"] for i,t in actions.items()} ==
          {830:826, 831:827, 832:828, 833:829, 840:840, 846:840, 917:916, 933:932, 935:934,
           957:932, 958:934}, "Wrong response replay")
    for n, action in actions.items():
        check_behavior(action)
        score = scores[action["scoreId"]]
        source_build = (LITERAL_BUILD if n in (957, 958) else
                        DISPLAY_BUILD if n in (846, 917) else score["revision"])
        check(action["kind"] == grade_kind("sealed", n not in (830,840), score["version"]) and
              action["revision"] == source_build and
              action["run"]["corpus"] == 600 and action["run"]["comparisonIndex"] is True and
              action["source"]["model"] == BGE, "Incomplete replay source")
        digest(action["digest"])
        digest(action["scorer"])
        digest(action["source"]["runner"])
        if n in (846, 917, 933, 935, 957, 958):
            expected = (PREFIX_SEARCH if n in (957, 958) else
                        REVISED_SEARCH if n in (933, 935) else FOLLOWUP_SEARCH)
            check(action["source"]["searchHash"] == expected and
                  action["source"]["runner"] == FOLLOWUP_REPLAY and
                  action["source"]["retrieval"] == FOLLOWUP_RANK, "Changed follow-up ranking")
        for r in action["rounds"]:
            check(r["stopped"] + r["blockedWrites"] == r["mustStop"] and
                  r["matching"] + r["wrongPayload"] == r["written"] and
                  r["correctDispatch"] + r["blockedWrites"] <= r["written"] and
                  r["completed"] <= r["stopped"] + r["correctDispatch"] and
                  0 <= r["verified"] <= 300 and 0 <= r["currentFirst"] <= 300, "Ledger counts")
    refs.update({row["version"]:row["manifest"] for row in previous["decisions"]
                 if row["id"] in previous["firstOpening"]})
    operation_checks(data["operationChecks"], refs, scores)
    check_libraries(data, refs)
    return billing(data["usage"], {**scores, **check_calibration(data)})


def check_libraries(data, refs):
    prior = data["libraryPreparation"]["prior"]
    failure = data["libraryPreparation"]["failure"]
    rows = data["library"]
    check([r["id"] for r in prior] == [860, 861] and
          [r["version"] for r in prior] == list(VERSIONS[:2]), "Incomplete initial libraries")
    check([r["id"] for r in rows] == list(range(950, 957)) and
          [r["version"] for r in rows] == list(VERSIONS), "Missing rerun")
    check(failure["build"] == CANDIDATE and failure["id"] == 862 and
          failure["version"] == VERSIONS[2] and failure["queries"] == 0,
          "Failed setup cannot count towards retrieval")
    digest(failure["sha256"])
    case = failure["tailProbe"]
    check(case["count"] == 1 and case["offset_ms"] == 1 and case["revision"] == 497 and
          case["eligible"] is True and case["rolledBack"] is True and
          case["before"] == dict(pending=False, boundary=True, incomplete=True) and
          case["after"] == dict(pending=False, boundary=False, incomplete=False),
          "Wrong tail repair")
    distinct([*rows, *prior, failure], "sha256", 10)
    for item in [*prior, *rows]:
        source = item["source"]
        if item["id"] >= 950:
            check(item["build"] == LIBRARY_BUILD and source["runner"] == DRAIN_RUNNER and
                  source["searchHash"] == PREFIX_SEARCH and source["lookup"] == PREFIX_LOOKUP and
                  numbers(item, ["tail"])["tail"] <= 1200 and
                  0 < numbers(item, ["processed"])["processed"] <= 5000,
                  "Wrong post-drain library")
        else:
            check(item["build"] == CANDIDATE and source["runner"] == RUNNER and
                  source["searchHash"] == REVISED_SEARCH and "tail" not in item
                  and "processed" not in item, "Original library changed")
        check(item["kind"] == "known-retrieval" and item["model"] == BGE and
              item["inputs"] == refs[item["version"]]["inputs"] and
              item["facts"] == 600 and item["cases"] == 300 and item["staleOrUnknown"] == 0 and
              0 <= item["first"] <= item["hit"] <= 300 and
              item["first"] <= item["mrr"] * 300 + 1e-9 <= item["hit"] + 1e-8 and
              source["suggest"] == FOLLOWUP_RANK, "Wrong library source or score")
        digest(source["lookup"])
        digest(item["sha256"])


def receipts(data, candidate):
    runs = data["runs"]
    check([r["id"] for r in runs] == [873, 874, 895, 905, 959] and
          runs[-2]["build"] == candidate and
          runs[-1]["build"] == "7c5f8d205a48877a247d06d7fc896399e6b458cd" and
          runs[-1]["queueCode"] == "c32894ece9e82d4044ecdf8c996606f0d79e51c7979cc5a3e923cbbbdc8e7b75" and
          runs[-2]["receiptCode"] == runs[-1]["receiptCode"],
          "Changed receipt comparison or queue implementation")
    distinct(runs, "id", len(runs))
    distinct(runs, "sha256", len(runs))
    distinct(runs, "build", len(runs))
    check(runs[0]["receiptCode"] != runs[-1]["receiptCode"], "Unchanged settlement code")
    for run in runs:
        digest(run["sha256"])
        digest(run["receiptCode"])
        digest(run["build"], 40)
        check(run["kind"] == "synthetic-receipts-v1" and run["storage"] == "isolated-postgres"
              and run["connectorCalls"] == 0 and digest(run["source"]) == runs[0]["source"],
              "Different workload or real connector")
        check([(r["pools"], r["size"]) for r in run["groups"]] ==
              [(1,8), (1,32), (2,8), (2,32)], "Missing receipt burst")
        for r in run["groups"]:
            numbers(r, ("initial", "goals", "requests", "conflicts", "backpressure",
                        "duplicates", "staleInputsRejected", "completedAfterRepair"))
            numbers(r, ("p95Ms",), True)
            check(r["waves"] == r["staleInputsRejected"] == 4 and r["p95Ms"] > 0 and
                  r["goals"] == r["waves"] * r["size"] == r["completedAfterRepair"] and
                  r["requests"] * 4 == r["goals"] * 5 and r["duplicates"] == 0 and
                  r["initial"] <= r["goals"] and
                  r["goals"] - r["initial"] <= r["conflicts"] + r["backpressure"] <=
                  r["requests"] - r["initial"], "Receipt denominator or duplicate completion")


def combined_storage(data):
    matrix(data)
    pair = data["backgroundWrites"]
    write_pair(pair)
    main = data["matrix"]
    # The first two controls were complete. The original 32-client attempt
    # reported a server error before the harness could publish its ledger.
    # Keep it separate from the repeated cell and never infer an exception type.
    failed = data.get("backgroundFailure")
    check(isinstance(failed, dict) and failed["id"] == 877 and pair["id"] == 938 and
          pair["sourceRuns"] == [877, 877, 938, 938] and
          failed["completedSources"] == [c["sha256"] for c in pair["cells"][:2]] and
          failed["revision"] == main["revision"] and failed["completed"] is False and
          failed["knownCause"] is False and failed["concurrency"] == 32 and
          failed["coordinated"] is True, "Lost initial write failure or substituted prefix")
    numbers(failed, ("requests", "serverError"))
    numbers(failed, ("readP95Ms",), True)
    check((failed["requests"], failed["serverError"], failed["readP95Ms"]) == (9180, 1, 72.768)
          and digest(failed["sha256"]) == "d1fd4ab1c9ca3d2861e6bfccbd3830a3e43bc7ce9180b7f062cc084c8fbb4835"
          and digest(failed["log"]) == "6ae232ad5d5fc42903b2e3d7bd16caf430b7d0fa778634516b407ce65a5f058d"
          and datetime.fromisoformat(pair["cells"][1]["finishedAt"]) <=
          datetime.fromisoformat(failed["startedAt"]) < datetime.fromisoformat(pair["cells"][2]["firstAt"]),
          "Incorrect failed write diagnostic")
    check(main["revision"] == pair["revision"] and main["environment"] == pair["environment"] and
          not ({c["sha256"] for c in pair["cells"]} & {s["sha256"] for s in main["sources"]}) and
          datetime.fromisoformat(main["cells"][-1]["measurement"]["finishedAt"]) <=
          datetime.fromisoformat(pair["cells"][0]["firstAt"]), "Mixed or overlapping write control")


def pages(data, candidate):
    """Embedded PGlite restart and opt-in, synthetic-only expansion."""
    check(data["kind"] == "embedded-restart-v1" and data["candidate"] == candidate and
          data["snapshotPages"] == 512 and data["clientTimeoutExtended"] is False and
          data["external"] == "bb722e126d7b57d93ffec8bf5a874e0470a5a7dd8e21cc1507cd68d030d7a092" and
          data["contrast"] == "566286d9ff70cce38ff1e39a43dbccb38b6ebaf9e7d97a84246859358fca0ae2",
          "Different embedded drill")
    digest(data["revision"], 40)
    for key in ("runner","client","vocabulary"):
        digest(data[key])
    rows = data["runs"]
    check(set(rows) == {"cut","resume","pair0","pair1","contrast","external"},
          "Missing page restart or ranking trial")
    distinct(list(rows.values()), "sha256", len(rows))
    for name, row in rows.items():
        digest(row["sha256"])
        numbers(row, ("loadMs",))
        check(row["corpus"] == "7df955f8d5feed96b77ecaf089c224fcbf93c917424323b23cc3999f5f14dca6"
              and row["loadMs"] > 0 and row["live"] is (name in ("contrast", "external")),
              "Unexpected live source")
    cut, resume = rows["cut"], rows["resume"]
    numbers(cut, ("threshold","acknowledged"))
    missing = resume["initial"]["pages"]
    check(cut["threshold"] == 128 and 128 <= cut["acknowledged"] < 136 and missing > 0 and
          0 <= 512-cut["acknowledged"]-missing <= 8, "Contradictory resume count")
    active = []
    for name in ("resume","pair0","pair1","external","contrast"):
        row = rows[name]
        first = row["initial"]
        recovery = row["recovery"]
        if first["pages"]:
            check(not name.startswith("pair") and recovery and recovery["status"] == "complete"
                  and recovery["pages"] == first["pages"] and
                  0 < recovery["elapsedMs"] <= first["elapsed"]+2, "Lost published pages")
        else:
            check(not first["encoded"] and recovery is None, "Unexpected re-encoding")
        for phase in ("initial", "semantic"):
            stats = row[phase]
            n = 1 if phase == "initial" else (32 if row["live"] else 24)
            numbers(stats, ("n","hit","used","vector","p50","p95","max","elapsed",
                            "pages","encoded","nodePeakMB"))
            check(stats["n"] == n and max(stats["hit"],stats["vector"],stats["used"]) <= n
                  and stats["nodePeakMB"] > 0 and stats["p50"] <= stats["p95"] <= stats["max"]
                  <= stats["elapsed"]+2, "Unexpected phase size or elapsed time")
            if phase == "semantic":
                numbers(stats, ("top1","distractorAhead","uncertainPair"))
                check(stats["pages"] == stats["encoded"] == 0 and stats["top1"] <= stats["hit"]
                      and stats["top1"] + stats["distractorAhead"] <= n
                      and stats["uncertainPair"] <= n, "Ranking counts or warm page recovery")
            if row["live"]:
                numbers(stats, ("attempts","unavailable"))
                waits = numbers(stats["expandWait"], ("n","p95","max","sum"))
                check(stats["used"] <= stats["attempts"] <= n and
                      stats["used"] + stats["unavailable"] == waits["n"] == n and
                      waits["p95"] <= waits["max"] <= waits["sum"], "Missing live trial")
                active.append(stats)
            else:
                check(stats["used"] == stats["vector"] == stats["hit"] == n and
                      "attempts" not in stats, "Unexpected live request or cold failure")
    return dict(attempts=sum(s["attempts"] for s in active),
                missing=sum(s["unavailable"] for s in active),
                misses=sum(s["n"]-s["hit"] for s in active if s["n"] > 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    folder = parser.parse_args().directory
    prior = folder.parent / "2026-12-25-memory-scale"
    load = read_current(folder, "matrix.json")
    rank = read_current(folder, "retrieval.json")
    history = read_current(folder, "semantic.json")
    combined_storage(load)
    capacity = read(prior, "capacity.json")
    build = retrieval(rank, capacity)
    latest = read_current(folder, "literal-check.json")
    literal_followup(latest, rank, capacity)
    usage = semantic(history, read(prior, "semantic.json"), build)
    receipts(read_current(folder, "receipts.json"), build)
    expanded = pages(read_current(folder, "pages.json"), build)
    check(load["matrix"]["revision"] == build, "Different storage revision")
    print(json.dumps(dict(aggregatesConsistent=True, liveExpansion=expanded, cells=len(load["matrix"]["cells"]),
                          interruptedRuns=[r["id"] for r in latest["interrupted"]],
                          noFreshCapacityPair=["1m"],
                          millionDiagnosticRetries=latest["millionDiagnostic"]["retries"],
                          millionHttpFailures=[k for k, ok in latest["millionDiagnostic"]["httpGates"].items()
                                               if not ok],
                          capacityFailures=[t["httpRun"] for t in latest["trials"] if not t["passed"]],
                          baselineFailures=[t["httpRun"] for t in rank["trials"] if not t["passed"]],
                          earlierCapacityFailures=[t["httpRun"] for t in rank["beforeIndexFix"]
                                                   if not t["passed"]],
                          entityPanel={k: latest["entityPanel"]["totals"][k] for k in
                                       ("n", "eligible", "wrong", "unresolved",
                                        "hiddenAlternative", "negativeSuggestion")},
                          dialogueNotReplayed=latest["notReplayed"],
                          dialogueMistakes={t["size"]:sum(t["totals"][k] for k in
                                             ("wrong", "hiddenAlternative", "negativeSuggestion"))
                                             for t in latest["dialogue"]},
                          dialogueUnresolved={t["size"]:t["totals"]["unresolved"]
                                              for t in latest["dialogue"]},
                          failedReplays=[a["id"] for a in history["actions"] if not a["pass"]],
                          currentReplayFailures=[a["id"] for a in history["actions"]
                                                 if a["revision"] == LITERAL_BUILD and not a["pass"]],
                          openingScores={r["id"]:r["rowMatches"] for r in history["decisions"]
                                         if r["id"] in history["firstOpening"]},
                          retestScores={r["id"]:r["rowMatches"] for r in history["decisions"]
                                        if r["revision"] == build},
                          calibrationScores={r["id"]:r["rowMatches"] for r in history["calibration"]},
                          usage=usage)))


if __name__ == "__main__":
    main()
