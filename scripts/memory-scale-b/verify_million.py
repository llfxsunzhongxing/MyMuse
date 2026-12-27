"""Pack and verify a fresh 1M triplet, three follow-up panels and SQL evidence.

No database or paid API is contacted. The public artifact contains counters
and digests only. --raw additionally rebuilds it from retained private logs.
"""

import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path

from million_fixture import budget
from run_clarification import SOURCE, grade as grade_panel, single
from run_million import PANELS, paths, verify_budget
from run_window import run_number
from score_capacity import BGE, check, digest, grade, log, numbers, version
from verify_aggregates import capacity_trials

SCHEMA = "mymuse.million.v1"
INDEXED = "mymuse.million.v2"
INPUTS = {
    "plain": SOURCE["1m"],
    "assisted": "f86eeedadff374fbb74f241f21db8561f5ba97d0516ba814bf8c7ceb2a171976",
    "clues": "959f9a0b1eaddbd56325aed194d9d925bfab2dd684322b0bf41fd01760f9aa4c",
    "occupied": "3ffd3946ddc6d3d18543a40668e014695ec695683de18ad629c859769bd51684",
}
WORK = ("plain", "assisted", "http", *PANELS)
RESOURCE_FIELDS = (
    "limit",
    "memorySwap",
    "nanoCpus",
    "indexBytes",
    "sharedBuffers",
    "lists",
    "recommended",
    "peers",
    "cacheBytes",
)
COUNTERS = (
    "refaults",
    "memoryMaxEvents",
    "oomKills",
    "deviceReadBytes",
    "indexHits",
    "indexReads",
    "tempBytes",
    "deadlocks",
)


def ledger(raw, *, empty=False):
    counts = numbers(raw, ("count", "controls", "failures", "cancellations", "unbudgeted"))
    times = numbers(raw, ("p50", "p95", "p99", "max"), True)
    check(
        counts["count"] >= (0 if empty else 1) and counts["controls"] <= counts["count"],
        "No submitted SQL or inconsistent controls",
    )
    check(
        not any(counts[k] for k in ("failures", "cancellations", "unbudgeted")),
        "Cancelled, failed or unbudgeted vector query",
    )
    check(
        times["p50"] <= times["p95"] <= times["p99"] <= times["max"]
        and bool(counts["count"]) == bool(times["max"]),
        "Invalid vector SQL clock",
    )
    return {**counts, **times}


def read_json(text):
    def unique(pairs):
        obj = dict(pairs)
        check(len(obj) == len(pairs), "Duplicate field")
        return obj

    def reject(value):
        raise ValueError("Non-finite value")

    return json.loads(text, object_pairs_hook=unique, parse_constant=reject)


def resource(row):
    values = numbers(row, (*RESOURCE_FIELDS, *COUNTERS))
    verify_budget(values)
    check(
        values["lists"] == 1536
        and values["cacheBytes"] <= values["limit"]
        and budget(values["indexBytes"], values["sharedBuffers"]) == values["recommended"],
        "Index or memory budget changed",
    )
    for key in ("boot", "at"):
        when = datetime.fromisoformat(row[key])
        check(when.tzinfo is not None, "Use timezone-aware resource timestamps")
        values[key] = when.isoformat()
    check(
        datetime.fromisoformat(values["boot"]) <= datetime.fromisoformat(values["at"]),
        "Sample predates database start",
    )
    return values


def window(records, revision):
    return checked_windows(records, revision, ("capacity", *PANELS))


def checked_windows(records, revision, stages):
    check([r["stage"] for r in records] == list(stages), "Missing or reordered stage")
    previous = None
    clean = []
    for r in records:
        check(r["completed"] is True and r["revision"] == revision, "Incomplete or mixed build")
        before, after = resource(r["before"]), resource(r["after"])
        for point in (before, after):
            check(point["oomKills"] == 0, "Database out of memory")
            if previous:
                check(
                    all(
                        point[k] == previous[k]
                        for k in (
                            "boot",
                            "limit",
                            "memorySwap",
                            "sharedBuffers",
                            "lists",
                            "nanoCpus",
                            "deadlocks",
                        )
                    ),
                    "Server restart or database configuration drift",
                )
                check(
                    datetime.fromisoformat(point["at"]) > datetime.fromisoformat(previous["at"])
                    and all(point[k] >= previous[k] for k in COUNTERS),
                    "Counters reset or clock reversed",
                )
            previous = point
        clean.append(
            dict(stage=r["stage"], before=before, after=after, revision=revision, completed=True)
        )
    return clean


def verify_retraction(timings, visible):
    check(
        set(timings) == {"index", "bytes", "estimatedCost", "updatesMs", "retractMs"}
        and timings["index"] == "memory_chunks_fact_scope",
        "Retraction did not use the scope index",
    )
    numbers(timings, ("bytes",))
    numbers(timings, ("estimatedCost", "retractMs"), True)
    check(timings["bytes"] > 0 and timings["estimatedCost"] > 0, "Invalid index statistics")
    updates = timings["updatesMs"]
    check(type(updates) is list and len(updates) == 24, "Incomplete update window")
    for ms in updates:
        numbers({"ms": ms}, ("ms",), True)
    ordered = sorted([*updates, timings["retractMs"]])
    check(
        ordered[0] > 0
        and visible["n"] == 25
        and [visible[k] for k in ("p50", "p95", "max")] == [ordered[i] for i in (12, 23, 24)],
        "Write visibility must include the final retraction",
    )


def collect_application(folder, first):
    """Regrade six raw application streams. Server evidence is checked separately."""
    raw, outputs, _ = paths(folder, first)
    sources = [log(f) for f in raw]
    triplet = grade(*(rows for rows, _ in sources[:3]))
    triplet["sourceDigests"] = [sha for _, sha in sources[:3]]
    check(triplet == read_json(outputs[0].read_bytes()), "Capacity grading drift")
    triplet.update(qualityRuns=[first, first + 1], httpRun=first + 2)
    panels = {}
    for kind, file, saved in zip(PANELS, raw[3:], outputs[1:], strict=True):
        outcome = grade_panel(file, kind, "1m")
        check(outcome == read_json(saved.read_bytes()), "Panel grading drift")
        panels[kind] = outcome
    sql = {key: ledger(rows[-1]["vectorSql"]) for key, (rows, _) in zip(WORK, sources, strict=True)}
    sql["resume"] = ledger(sources[3][0][-1]["resumeSql"], empty=True)
    trial = dict(
        first=first,
        capacity=triplet,
        panels=panels,
        sql=sql,
    )
    http_end = sources[2][0][-1]
    if "retraction" in http_end:
        trial["retraction"] = http_end["retraction"]
    return trial


def collect(folder, first):
    journal = paths(folder, first)[2].read_bytes()
    records = [read_json(line) for line in journal.splitlines()]
    trial = collect_application(folder, first)
    trial["resources"] = window(records, trial["capacity"]["build"]["revision"])
    trial["journalDigest"] = hashlib.sha256(journal).hexdigest()
    return trial


def validate_application(trial):
    """Original application gates; not an assertion about cgroup/OOM counters."""
    first = run_number(trial["first"])
    data = trial["capacity"]
    check(
        data["size"] == "1m"
        and data["qualityRuns"] == [first, first + 1]
        and data["httpRun"] == first + 2
        and data["http"]["chunks"] == 1411159,
        "Wrong run or scope",
    )
    build = data["build"]
    raw_build = dict(build, exact=False, allowWidening=True)
    check(
        version({"build": raw_build}) == build
        and build["probes"] == 48
        and build["candidates"] == 128
        and build["wakeOnCommit"],
        "Serving plan changed",
    )
    fixture = {"source": {"model": BGE}, "bulkLoad": {"authorized": 1000000, "chunks": 1413169}}
    capacity_trials({"trials": [data], "datasets": {"1m": fixture}})
    check(data["passed"] is True, "Capacity gate failed")
    http = data["http"]
    # Match score_capacity.http even when the raw measurements are kept private:
    # a cold request, 8 warm-ups, both timed sets, one observation per mutation
    # and a sibling-agent isolation check after every update except retraction.
    numbers(http, ("issued", "paused", "errors", "degraded", "crossScope", "outstanding", "stale"))
    minimum = http["concurrency1"]["n"] + http["concurrency8"]["n"] + 2 * http["visible"]["n"] + 8
    check(http["issued"] >= minimum and http["paused"] <= http["issued"], "HTTP request count")
    check(
        set(trial["panels"]) == set(PANELS) and set(trial["sql"]) == {*WORK, "resume"},
        "Missing panel or SQL statistics",
    )
    stats = trial["sql"]
    for key in (*WORK, "resume"):
        entry = ledger(stats[key], empty=key == "resume")
        check(stats[key] == entry, "Unknown measurement fields")
        if key in ("plain", "assisted"):
            side = data[key]
            check(
                side["queryHash"] == INPUTS[key]
                and side["overall"]["negativeSuggestions"] == 0
                and side["overall"]["n"] == 1200,
                "Wrong questions or unsafe answer",
            )
            check(
                entry["count"] == 1200 + side["widened"]
                and entry["controls"] == side["directChecks"],
                "Missing vector query or unexpected retry",
            )
        else:
            check(entry["controls"] == 0, "Unexpected exact-ID control")
    digests = list(data["sourceDigests"])
    for kind, row in trial["panels"].items():
        check(row["build"] == build, "Mixed builds across capacity and conversation")
        normalized = single(dict(row, build=raw_build), kind, "1m")
        check(normalized == {k: v for k, v in row.items() if k != "sha256"}, "Wrong panel summary")
        digests.append(digest(row["sha256"]))
        if kind == "dialogue":
            totals = row["totals"]
            check(
                totals["eligible"] == 582
                and totals["hidden"] == 318
                and totals["noAnswer"] == 300
                and not any(
                    totals[k]
                    for k in ("wrong", "unresolved", "hiddenAlternative", "negativeSuggestion")
                ),
                "Unresolved or incorrect conversation or changed visibility",
            )
        else:
            check(
                row["probes"] == INPUTS[kind]
                and all(g["unrelated"] == 0 for g in row["groups"].values()),
                "Unexpected date sample or unsafe suggestion",
            )
    check(len(set(digests)) == 6, "Duplicate measurement")
    return digests


def validate(trial):
    digests = validate_application(trial)
    data = trial["capacity"]
    digest(trial["journalDigest"])
    clean = window(trial["resources"], data["build"]["revision"])
    check(clean == trial["resources"], "Unexpected resource fields")
    measured = datetime.fromisoformat(data["http"]["at"])
    check(
        datetime.fromisoformat(clean[0]["before"]["at"])
        <= measured
        <= datetime.fromisoformat(clean[0]["after"]["at"]),
        "HTTP outside the recorded window",
    )
    return digests


def verify(document):
    check(document["format"] in (SCHEMA, INDEXED) and document["runs"], "No complete runs")
    indexed = document["format"] == INDEXED
    seen = set()
    sequences = set()
    build = None
    end = None
    for trial in document["runs"]:
        values = validate(trial)
        check(("retraction" in trial) == indexed, "Missing or mixed retraction measurements")
        if indexed:
            verify_retraction(trial["retraction"], trial["capacity"]["http"]["visible"])
        frames = trial["resources"]
        start = datetime.fromisoformat(frames[0]["before"]["at"])
        check(end is None or end < start, "Overlapping or out-of-order trial windows")
        end = datetime.fromisoformat(frames[-1]["after"]["at"])
        ids = {run_number(trial["first"] + i) for i in range(6)}
        previous = set(values + [trial["journalDigest"]])
        check(not (seen & previous or sequences & ids), "Overlapping trials")
        current = trial["capacity"]["build"]
        if build is None:
            build = current
        check(build == current, "Different builds")
        seen.update(previous)
        sequences.update(ids)
    return {
        "accepted": True,
        "runs": len(document["runs"]),
        "revision": build["revision"],
        "ids": [r["first"] for r in document["runs"]],
        "sqlCalls": sum(s["count"] for r in document["runs"] for s in r["sql"].values()),
        "cancelled": 0,
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("report", type=Path)
    p.add_argument("--raw", type=Path, help="Regrade the private logs as well")
    p.add_argument("--pack", type=run_number, nargs="+", help="Create a new sanitized report")
    a = p.parse_args()
    if a.pack and not a.raw:
        p.error("--pack requires --raw")
    if a.pack:
        runs = [collect(a.raw, n) for n in a.pack]
        schema = INDEXED if "retraction" in runs[0] else SCHEMA
        doc = {"format": schema, "runs": runs}
        result = verify(doc)
        with a.report.open("x", encoding="utf8") as f:
            json.dump(doc, f, indent=2, allow_nan=False)
            f.write("\n")
    else:
        doc = read_json(a.report.read_bytes())
        result = verify(doc)
        if a.raw:
            check(doc["runs"] == [collect(a.raw, n) for n in result["ids"]], "Raw results differ")
    print(json.dumps({**result, "rawChecked": a.raw is not None}))


if __name__ == "__main__":
    main()
