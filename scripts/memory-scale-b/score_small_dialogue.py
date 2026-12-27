"""Regrade the 100k conversation and two independent date-control runs.

This script never opens the service, database or private question text.
Use separate IDs for each stage. The historical panels pin the questions
and visibility counts, not the resulting first-turn success or latency.
"""
import argparse
import json
from pathlib import Path

from run_clarification import grade, single
from run_window import run_number
from score_capacity import GROUPS, check, digest, log
from verify_batches import memory
from verify_million import ledger, read_json

PANELS = ("dialogue", "clues", "occupied")
ARCHIVED = Path(__file__).resolve().parents[2] / "docs/verification/2026-12-26-memory-scale/retrieval.json"
SIZE = "100kv4"


def references():
    reports = read_json(ARCHIVED.read_bytes())
    result = {}
    for key in PANELS:
        selected, = [row for row in reports[key]
                     if row["size"] == SIZE and row.get("phase") != "before"]
        result[key] = selected
    return result


def verify(data, trial):
    check(trial["size"] == SIZE and trial["passed"] is True and data["kind"] == "mymuse.small-dialogue.v1",
          "Not the 100k trial")
    old = references()
    ids = {*trial["qualityRuns"], trial["httpRun"]}
    hashes = set(trial["sourceDigests"])
    cols = ("panels","ids","workers")
    check(all(set(data[c]) == set(PANELS) for c in cols)
          and set(data["sql"]) == {*PANELS,"resume"}, "Incomplete trial")
    for k, stats in data["sql"].items():
        check(stats == ledger(stats, empty=k == "resume") and not stats["controls"],
              "Unexpected SQL probe")
    for key, row in data["panels"].items():
        memory(data["workers"][key], shared=True)
        number = data["ids"][key]
        check(type(number) is int and run_number(number) not in ids and digest(row["sha256"]) not in hashes,
              "Reused measurement")
        ids.add(number)
        hashes.add(row["sha256"])
        check(row["build"] == trial["build"] and row["probes"] == old[key]["probes"]
              and row["sha256"] != old[key]["sha256"], "Changed build, probes or reused historical logs")
        build = dict(trial["build"], exact=False, allowWidening=True)
        clean = single(dict(row, build=build), key, SIZE)
        check(clean == {k:v for k,v in row.items() if k != "sha256"}, "Wrong normalized panel")
        if key == "dialogue":
            check(all(row["groups"][group][k] == old[key]["groups"][group][k]
                      for group in GROUPS for k in ("n","eligible","hidden","noAnswer")),
                  "Changed dialogue population")
            check(not any(row["totals"][k] for k in
                          ("wrong","unresolved","hiddenAlternative","negativeSuggestion")),
                  "Wrong, unresolved or hidden answer")
        else:
            check(all(g["unrelated"] == 0 for g in row["groups"].values())
                  and row["groups"]["wrongDate"]["abstained"] == 150,
                  "Accepted a wrong date or unrelated answer")


def combine(folder, ids, capacity):
    result = dict(kind="mymuse.small-dialogue.v1", panels={}, ids={}, sql={}, workers={})
    for name, n in zip(PANELS, ids, strict=True):
        path = folder / f"{name}{run_number(n)}.log"
        panel = grade(path, name, SIZE)
        rows, raw = log(path)
        check(raw == panel["sha256"], "Changed during grading")
        result["ids"][name] = n
        result["panels"][name] = panel
        result["sql"][name] = ledger(rows[-1]["vectorSql"])
        if name == "dialogue":
            result["sql"]["resume"] = ledger(rows[-1]["resumeSql"], empty=True)
        data = read_json(path.with_suffix(".memory.json").read_bytes())
        result["workers"][name] = memory(data, shared=True)
    verify(result, capacity)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("capacity", type=Path)
    for suite in PANELS:
        parser.add_argument(suite, type=run_number)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    trial = read_json(args.capacity.read_bytes())
    data = combine(args.folder, [getattr(args, key) for key in PANELS], trial)
    with args.out.open("x", encoding="utf8") as target:
        json.dump(data, target, indent=2, allow_nan=False)
        target.write("\n")
    print(json.dumps(data["panels"]["dialogue"]["totals"]))
