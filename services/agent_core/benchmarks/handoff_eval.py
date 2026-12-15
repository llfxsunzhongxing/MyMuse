"""Summarize a counterbalanced human handoff trial from recorded observations."""

from __future__ import annotations

import argparse
import csv
import json
import math
import platform
from datetime import datetime, timezone
from pathlib import Path
from statistics import median

ARMS = ("transcript", "handoff")
FIELDS = ("last_processed_ok", "files_changed_ok", "unfinished_ok", "open_conclusions_ok")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("observations", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    paired: dict[tuple[str, str], dict] = {}
    scenarios: dict[str, set] = {}
    sequences: dict[str, set] = {}
    with args.observations.open(encoding="utf-8-sig", newline="") as stream:
        for line, row in enumerate(csv.DictReader(stream), start=2):
            try:
                participant, arm, scenario = (
                    row[key].strip() for key in ("participant", "arm", "scenario")
                )
                order = int(row["order"])
                elapsed = float(row["elapsed_seconds"])
                checks = tuple(int(row[key]) for key in FIELDS)
                if (
                    not participant
                    or not scenario
                    or arm not in ARMS
                    or order not in (1, 2)
                    or (participant, arm) in paired
                    or not math.isfinite(elapsed)
                    or elapsed <= 0
                    or any(score not in (0, 1) for score in checks)
                ):
                    raise ValueError("invalid observation")
            except (KeyError, TypeError, ValueError):
                parser.error(f"invalid, incomplete or repeated observation on line {line}")
            paired[participant, arm] = {
                "scenario": scenario, "order": order, "seconds": elapsed, "correct": all(checks)
            }
            scenarios.setdefault(scenario, set()).add(arm)
            sequences.setdefault(arm, set()).add(order)

    participants = sorted({person for person, _ in paired})
    if len(participants) < 2:
        parser.error("record at least two participants in a counterbalanced order")
    for person in participants:
        before, after = (paired.get((person, arm)) for arm in ARMS)
        if not before or not after or before["scenario"] == after["scenario"] or before["order"] == after["order"]:
            parser.error(f"{person} needs both arms, with two different scenarios and orders")
    if any(arms != set(ARMS) for arms in scenarios.values()) or any(
        sequences.get(arm) != {1, 2} for arm in ARMS
    ):
        parser.error("each scenario must appear in both arms and each arm must appear in both orders")
    summary = {}
    for arm in ARMS:
        rows = [paired[person, arm] for person in participants]
        correct = [row["seconds"] for row in rows if row["correct"]]
        summary[arm] = {
            "observations": len(rows),
            "allFieldsCorrect": len(correct),
            "medianSecondsAllTrials": median([row["seconds"] for row in rows]),
            "medianSecondsCorrectTrials": median(correct) if correct else None,
        }
    both_correct = [
        paired[person, "transcript"]["seconds"] - paired[person, "handoff"]["seconds"]
        for person in participants
        if all(paired[person, arm]["correct"] for arm in ARMS)
    ]
    report = {
        "kind": "human-handoff-counterbalanced",
        "timeUtc": datetime.now(timezone.utc).isoformat(),
        "reportHost": platform.platform(),
        "participants": len(participants),
        "scenarios": sorted(scenarios),
        "arms": summary,
        "pairedCorrectTrials": len(both_correct),
        "pairedMedianSecondsSaved": median(both_correct) if both_correct else None,
    }
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
