"""Pair every answerable query by position, without publishing questions or row IDs."""
import argparse
import hashlib
import json
from pathlib import Path

from audit_openings import OUTCOMES, outcomes
from score_capacity import GROUPS, check, digest, log, one, suite


def margins(group):
    return [group["first"], group["hit"] - group["first"],
            group["answerable"] - group["hit"] - group["abstainedPositive"],
            group["abstainedPositive"]]


def verify(panel, before, after, logs, body=None):
    """Every stratum must reproduce both independently scored populations."""
    check(len(logs) == 2 and digest(logs[0]) != digest(logs[1]) and panel["logs"] == logs and
          panel["queryHash"] == before["queryHash"] == after["queryHash"] and
          set(panel["groups"]) == set(GROUPS[:-2]), "Changed comparison or question set")
    for group, table in panel["groups"].items():
        check(len(table) == 4 and all(len(row) == 4 and
              all(type(n) is int and n >= 0 for n in row) for row in table),
              "Expected four possible rank outcomes")
        check([sum(row) for row in table] == margins(before["groups"][group]) and
              [sum(column) for column in zip(*table)] == margins(after["groups"][group]) and
              sum(map(sum, table)) == 150, "Paired ranks disagree with measured totals")
        if body is not None and group in body["groups"]:
            quotes = [[0] * 4 for _ in range(4)]
            for paths in body["groups"][group].values():
                for path, count in paths.items():
                    quotes[int(path[1])][int(path[2])] += count
            check(table == quotes, "Quoted outcomes contradict the full-text audit")


def compare(questions, before, after, assisted=False, after_diagnostic=False):
    raw = questions.read_bytes()
    probes = [json.loads(line) for line in raw.splitlines()]
    check(len(probes) == 1200, "Expected all questions, including the negatives")
    inputs = [log(path) for path in (before, after)]
    size = one(inputs[0][0], "start")["size"]
    measured = [suite(rows, size, assisted, diagnostic=after_diagnostic and i == 1)[1]
                for i, (rows, _) in enumerate(inputs)]
    logs = [key for _, key in inputs]
    ranks = [outcomes(probes, one(rows, "issues")) for rows, _ in inputs]
    groups = {k: [[0] * 4 for _ in range(4)] for k in GROUPS[:-2]}
    for i, old in ranks[0].items():
        groups[probes[i]["category"]][OUTCOMES.index(old)][OUTCOMES.index(ranks[1][i])] += 1
    panel = dict(queryHash=hashlib.sha256(raw).hexdigest(), logs=logs, groups=groups)
    verify(panel, *measured, logs)
    return panel


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("questions", type=Path)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--assisted", action="store_true")
    parser.add_argument("--after-diagnostic", action="store_true")
    args = parser.parse_args()
    print(json.dumps(compare(args.questions, args.before, args.after, args.assisted, args.after_diagnostic), allow_nan=False))
