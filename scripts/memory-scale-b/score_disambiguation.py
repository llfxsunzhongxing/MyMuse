"""Aggregate only verified local reports. No prompt, key or query text is exported."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from prepare_stale import require
from score_raw_pairs import compare, records_from_log
from score_stability import burst, check_sql
from score_stale import grade


def ordinary(logs, number):
    log = logs / f"quality{number}.log"
    ledger, = [json.loads(s) for s in (logs / f"local-raw{number}.jsonl").read_bytes().splitlines()]
    raw = log.read_bytes()
    rows = records_from_log(raw)
    require(ledger["completed"] and ledger["stage"] == log.stem and ledger["size"] == "1m"
            and ledger["sha256"] == sha256(raw).hexdigest()
            and ledger["revision"] == rows[0]["build"]["revision"]
            and ledger["before"]["boot"] == ledger["after"]["boot"], "Unclosed probe")
    check_sql(rows[-1]["vectorSql"], 1200)
    return log, rows[-1]["vectorSql"]


def repeated(folder, variants):
    reports = {}
    for left, right in variants:
        records = []
        for name in (left, right):
            path = folder / (name + ".jsonl")
            score = grade(path)
            labels = [json.loads(s) for s in (folder/"labels-holdout.jsonl").read_bytes().splitlines()]
            rows = [json.loads(s) for s in path.read_bytes().splitlines()][1:-1]
            missed, false = set(), set()
            for row in rows:
                i, decisions = row["id"], row["decisions"]
                slot = labels[i]["slot"]
                if decisions[slot] == "compatible":
                    missed.add(i)
                if decisions[1-slot] in ("conflict", "uncertain"):
                    false.add(i)
            records.append((score, missed, false))
        a, b = records
        require(a[0]["judge"] == b[0]["judge"] and a[0]["inputs"] == b[0]["inputs"] and
                a[0]["logSha256"] != b[0]["logSha256"], "Not a repeat")
        reports[left] = dict(missedBoth=len(a[1] & b[1]), falseBoth=len(a[2] & b[2]),
                             trials=[a[0], b[0]])
    return reports


def contrast(stale):
    panels = {}
    for name in ("zh30e", "zh30f", "zh30g", "zh30g-repeat", "zh30j", "zh30z", "zh30z-repeat"):
        raw = (stale / (name + ".json")).read_bytes()
        item = json.loads(raw.decode("utf-8-sig"))
        rows = item.pop("results")
        require(item["calls"] == 24 and len(rows) == 12 and
                item["casesHash"] == "eacef820ddad5614ce60008892eccdbbac0d1a607f3714810ea8ddb30abba370"
                and all(len(r) == 2 and all(len(j) == 2 and all(type(v) is bool for v in j)
                                            for j in r) for r in rows), "Bad contrast")
        panels[name] = dict(**item, log=sha256(raw).hexdigest(),
                            detected=sum(a[0] for a, b in rows),
                            falseControls=sum(b[0] for a, b in rows),
                            unrelated=sum(a[1]+b[1] for a, b in rows))
    require(panels["zh30g"]["build"] == panels["zh30g-repeat"]["build"], "Different code")
    return panels


def summarize(root):
    logs = root / "localReports"
    stale = root / "stale-v1"
    baseline, old_sql = ordinary(logs, 5901)
    candidate, new_sql = ordinary(logs, 6002)
    raw = compare(baseline, candidate)
    raw["baseline"]["sql"] = old_sql
    raw["candidate"]["sql"] = new_sql
    writes = {}
    for n in range(6010, 6014):
        path = logs / f"burst{n}.json"
        result = burst(path)
        phases = result["writePhases"]
        cell = json.loads(path.read_bytes())
        require(cell["revision"] == "a90c4413af0b162db717dda3e50c54ed8a209bcf"
                and cell["ann"] == "mock" and cell["config"]["consumerWorkers"] == 4
                and cell["config"]["warmupMs"] == 10000, "Wrong load configuration")
        result["revision"] = cell["revision"]
        result["config"] = cell["config"]
        level = cell["results"]["writeHeavy"]["levels"][0]
        require(phases["grouping"] is (n in (6011, 6012)) and
                0 < phases["postgresCommit"]["count"] <= result["factsAccepted"]
                and result["durationMs"] == 60000 and not level["database"]["deadlocks"]
                and not level["backlog"]["end"], "Invalid group run")
        writes[n] = result
    require(len({w["log"] for w in writes.values()}) == 4, "Repeated write cell")
    panels = repeated(stale, [("h29a", "h29repeat"), ("h30a", "h30repeat"),
                              *[(f"h30{i}", f"h30{i}-repeat") for i in "cdfgjkz"]])
    development = {part+"30"+name: grade(stale/f"{part}30{name}.jsonl")
                   for name in "abcdfgjkz" for part in "dv"}
    chinese = contrast(stale)
    require(len({chinese[name]["build"] for name in ("zh30z", "zh30z-repeat")} |
                {t["build"] for t in panels["h30z"]["trials"]} |
                {development[name]["build"] for name in ("d30z", "v30z")}) == 1,
            "Mixed final builds")
    log = (logs / "dialogue6020.log").read_bytes()
    dialogue = json.loads(log.splitlines()[-1])
    require(dialogue["suite"] == "B-entity-panel-20261226-v1" and
            dialogue["build"]["revision"] == raw["candidate"]["build"]["revision"] and
            dialogue["size"] == "1m" and not dialogue["wrong"] and not dialogue["missed"] and
            dialogue["restarted"] == 1 and dialogue["ordinalChecks"] == 12 and
            dialogue["rejected"] == 24 and not any(dialogue[k] for k in
            ("actionsCreated", "tasksCreated", "toolCalls")) and
            sum(v["n"] for v in dialogue["groups"].values()) == 325, "Invalid dialogue")
    dialogue["log"] = sha256(log).hexdigest()
    return dict(raw=raw, dialogue=dialogue, chinese=chinese, repeated=panels, development=development, writes=writes)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    print(json.dumps(summarize(args.root), indent=2, allow_nan=False))
