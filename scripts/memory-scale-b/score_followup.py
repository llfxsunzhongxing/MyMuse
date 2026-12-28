"""Verify the follow-up run against private, hash-pinned logs and export aggregates only."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from prepare_stale import require
from score_raw_pairs import compare, records_from_log
from score_stability import burst, check_sql
from score_stale import grade


def race(folder, n, model, reboot):
    log = (folder / f"race{n}.log").read_bytes()
    report = json.loads(log)
    rows = report["rows"]
    require(report["delayMs"] == 4200 and len(rows) == 3, "Bad process count or delay")
    for row in rows:
        check_sql(row["vector"], 4)
        require(row["model"] == model and 4200 <= row["prepared"] <= row["elapsed"], "Bad race")
    if reboot:
        meta = json.loads((folder / f"race{n}.json").read_bytes())
        require(meta["before"] != meta["after"] and meta["exit"] == meta["sharedBlocks"] == 0
                and meta["pages"]["bytes"] > 8*2**30 and meta["pages"]["resident"] < 1024,
                "Incomplete cold run")
        report["restart"] = meta
    report["sha256"] = sha256(log).hexdigest()
    return report


def collect(folder, reboot, repeat):
    logs = folder / "localReports"
    paths = [logs / f"quality{n}.log" for n in [5803, 5901]]
    raw = compare(*paths)
    require(raw["baseline"]["build"]["revision"].startswith("f5d030b")
            and raw["candidate"]["build"]["revision"].startswith("474891c"), "Source changed")
    for label, path in zip(("baseline", "candidate"), paths, strict=True):
        stats = records_from_log(path.read_bytes())[-1]["vectorSql"]
        check_sql(stats, 1200)
        raw[label]["vectorSql"] = stats
    stale = {}
    for part in "dvh":
        pair = [grade(folder / "stale-v1" / (part + suffix + ".jsonl")) for suffix in ("28f", "29a")]
        require(pair[0]["inputs"] == pair[1]["inputs"] and pair[0]["judge"] != pair[1]["judge"]
                and pair[1]["build"].startswith("fe25219"), "Not paired")
        stale[part] = pair
    repeated = grade(folder / "stale-v1" / "h29repeat.jsonl")
    first = stale["h"][1]
    require(all(first[k] == repeated[k] for k in ["inputs", "judge", "labels", "provider"])
            and first["logSha256"] != repeated["logSha256"], "Not a distinct repeat")
    stale["repeat"] = repeated
    writes = {n: burst(logs / f"burst{n}.json") for n in range(5910, 5914)}
    require(len(set(cell["log"] for cell in writes.values())) == 4, "Reused burst")
    model = raw["candidate"]["model"]
    first_boot = race(logs, reboot, model, True)
    second_boot = race(logs, repeat, model, True)
    require(first_boot["restart"]["after"] == second_boot["restart"]["before"]
            and first_boot["sha256"] != second_boot["sha256"], "Expected two consecutive boots")
    return dict(raw=raw, stale=stale, writes=writes, delayed=race(logs, 5902, model, False),
                cold=first_boot, repeatedCold=second_boot)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("reboot", type=int)
    parser.add_argument("repeat", type=int)
    args = parser.parse_args()
    print(json.dumps(collect(args.folder, args.reboot, args.repeat), indent=2, allow_nan=False))
