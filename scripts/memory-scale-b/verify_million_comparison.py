"""Recheck the original capacity control and paired read-only IVF probes.

Keep diagnostics separate from the post-change application acceptance runs.
This command does not start a database, change resource limits or call an API.
"""

import argparse
from datetime import datetime
import json
from pathlib import Path

from measure_ivf import regrade
from million_fixture import MIB, budget
from run_window import run_number
from score_capacity import BGE, check, digest, grade, log, numbers, version
from verify_aggregates import capacity_trials
from verify_million import COUNTERS, INPUTS, RESOURCE_FIELDS, read_json, verify

SCHEMA = "mymuse.million.comparison.v1"


def collect(folder, first, low, high):
    names = ("quality", "quality", "http")
    sources = [log(folder / f"{key}{first + i}.log") for i, key in enumerate(names)]
    control = grade(*(rows for rows, _ in sources))
    control["sourceDigests"] = [sha for _, sha in sources]
    check(control == read_json((folder / f"accept{first + 2}.json").read_bytes()), "Control drift")
    control.update(qualityRuns=[first, first + 1], httpRun=first + 2)
    probes = []
    for n in (low, high):
        raw = folder / f"ivf{n}.log"
        stored = read_json(raw.with_suffix(".json").read_bytes())
        check(stored["id"] == n and regrade(raw) == stored["query"], "Probe does not match log")
        probes.append(stored)
    return dict(format=SCHEMA, control=control, probes=probes)


def check_group(values, size):
    numbers(values, ("n", "cancelled", "reads", "temp"))
    numbers(values, ("p50", "p95", "max", "elapsedMs", "readMs"), True)
    check(
        set(values)
        == {"n", "cancelled", "reads", "temp", "p50", "p95", "max", "elapsedMs", "readMs"}
        and values["n"] == size
        and values["cancelled"] == 0
        and 0 < values["p50"] <= values["p95"] <= values["max"] <= values["elapsedMs"]
        and values["readMs"] <= values["elapsedMs"],
        "Incomplete probe or inconsistent times",
    )


def check_probes(probes, http_at):
    check(len(probes) == 2, "Need two diagnostic measurements")
    anchor = probes[0]["query"]
    check(anchor["source"] == INPUTS["plain"] and anchor["model"] == BGE, "Probe inputs")
    previous = None
    last = datetime.fromisoformat(http_at)
    for item, fitted in zip(probes, (False, True), strict=True):
        check(set(item) == {"id", "query", "before", "after"}, "Unknown probe fields")
        data = item["query"]
        keys = ("cohort", "statement", "model", "source", "revision")
        check(set(data) == {*keys, "sha256", "first", "repeat"}, "Unexpected probe data")
        for key in keys:
            check(digest(data[key], 40 if key == "revision" else 64) == anchor[key], "Unpaired SQL")
        digest(data["sha256"])
        check_group(data["first"], 49)
        check_group(data["repeat"], 147)
        for sample in (item["before"], item["after"]):
            numbers(sample, (*RESOURCE_FIELDS, *COUNTERS))
            target = budget(sample["indexBytes"], sample["sharedBuffers"])
            current = datetime.fromisoformat(sample["at"])
            check(
                set(sample) == {*RESOURCE_FIELDS, *COUNTERS, "boot", "at"}
                and current > last >= datetime.fromisoformat(sample["boot"])
                and sample["nanoCpus"] == 4_000_000_000
                and sample["peers"] == sample["oomKills"] == 0
                and sample["lists"] == 1536
                and sample["recommended"] == target > 1280 * MIB
                and sample["limit"] == sample["memorySwap"] == (target if fitted else 1280 * MIB)
                and sample["cacheBytes"] <= sample["limit"],
                "Unexpected fixture or clock",
            )
            if previous:
                check(
                    all(sample[k] == previous[k] for k in ("boot", "indexBytes", "sharedBuffers"))
                    and all(sample[k] >= previous[k] for k in COUNTERS),
                    "Rebuild, restart or counter reset",
                )
            previous, last = sample, current
    check(probes[0]["query"]["sha256"] != probes[1]["query"]["sha256"], "Reused probe")
    return last


def compare(doc, accepted=None):
    check(doc["format"] == SCHEMA and set(doc) == {"format", "control", "probes"}, "Report format")
    trial, pair = doc["control"], doc["probes"]
    q, second = trial["qualityRuns"]
    ids = [run_number(x) for x in (q, second, trial["httpRun"], *(p["id"] for p in pair))]
    check(ids[:3] == [q, q + 1, q + 2] and len(set(ids)) == 5, "Unexpected measurement IDs")
    build = trial["build"]
    check(
        trial["size"] == "1m"
        and trial["http"]["chunks"] == 1411159
        and version({"build": dict(build, exact=False, allowWidening=True)}) == build
        and build["probes"] == 48
        and build["candidates"] == 128
        and build["wakeOnCommit"]
        and all(trial[k]["queryHash"] == INPUTS[k] for k in ("plain", "assisted"))
        and len(set(trial["sourceDigests"])) == 3,
        "Unexpected baseline",
    )
    fixture = {"source": {"model": BGE}, "bulkLoad": {"authorized": 1000000, "chunks": 1413169}}
    capacity_trials({"trials": [trial], "datasets": {"1m": fixture}})
    last = check_probes(pair, trial["http"]["at"])
    if accepted is not None:
        verify(accepted)
        for run in accepted["runs"]:
            baseline = run["capacity"]
            start = run["resources"][0]["before"]
            # Only instrumentation and the test harness may differ from the control.
            check(
                dict(baseline["build"], revision=build["revision"]) == build
                and baseline["build"]["revision"] == pair[0]["query"]["revision"]
                and not set(ids).intersection(range(run["first"], run["first"] + 6))
                and not set(trial["sourceDigests"]).intersection(baseline["sourceDigests"])
                and start["limit"] == pair[1]["after"]["limit"]
                and datetime.fromisoformat(start["at"]) > last,
                "Acceptance conditions differ or diagnostics were reused",
            )
            last = datetime.fromisoformat(run["resources"][-1]["after"]["at"])
    return {
        "controlPassed": trial["passed"],
        "probeIds": ids[-2:],
        "repeatP95ms": [p["query"]["repeat"]["p95"] for p in pair],
        "deviceReadBytes": [
            p["after"]["deviceReadBytes"] - p["before"]["deviceReadBytes"] for p in pair
        ],
        "matchedTrials": len(accepted["runs"]) if accepted else 0,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--million", type=Path, help="Match formal runs to this control")
    parser.add_argument("--raw", type=Path, help="Regrade both probes and the control")
    parser.add_argument("--pack", type=run_number, nargs=3, metavar=("FIRST", "LOW", "HIGH"))
    args = parser.parse_args()
    if args.pack and not args.raw:
        parser.error("--pack requires --raw")
    data = collect(args.raw, *args.pack) if args.pack else read_json(args.report.read_bytes())
    result = compare(data, read_json(args.million.read_bytes()) if args.million else None)
    if args.raw and not args.pack:
        first = data["control"]["qualityRuns"][0]
        check(collect(args.raw, first, *result["probeIds"]) == data, "Measurements differ")
    if args.pack:
        with args.report.open("x", encoding="utf8") as output:
            json.dump(data, output, indent=2, allow_nan=False)
            output.write("\n")
    print(json.dumps({**result, "rawChecked": args.raw is not None}))


if __name__ == "__main__":
    main()
