"""Keep all three post-freeze runs. Publish latency histograms, never personal text."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_capacity import check, digest, numbers
from score_cues import grade
from verify_batches import memory
from verify_million import ledger, read_json

FORMAT = "mymuse.cue-repeat.v1"
PHASES = ("visibility","retired","vector","candidates")


def summarize(folder, logs):
    check(len(logs) == 3, "Expected three repeat logs")
    grades = grade(folder, "holdout", logs)
    trials, slow = [], []
    for path, meta in zip(logs, grades["trials"], strict=True):
        raw = path.read_bytes()
        check(sha256(raw).hexdigest() == meta["sha256"], "Changed source")
        rows = [read_json(line) for line in raw.splitlines()]
        preds = [r for r in rows if r["stage"] == "prediction"]
        check(len(preds) == meta["total"]["issued"], "Missing prediction")
        slugs = [(r["id"],r["keys"],r["uncertain"],r["clarify"]) for r in preds]
        delayed = {r["id"] for r in preds if r["elapsed"]>1000}
        slow.append(delayed)
        samples = [r["elapsed"] for r in preds]
        workers = memory(read_json(path.with_suffix(".memory.json").read_bytes()), True)
        trials.append(dict(log=meta["sha256"], build=meta["build"], total=meta["total"],
                           vectorSql=ledger(meta["vectorSql"]), timing=meta["timing"],
                           over500=sum(v>500 for v in samples), over1000=len(delayed),
                           maxMs=round(max(samples),3), workers=workers,
                           order=sha256(json.dumps(slugs,separators=(",",":")).encode()).hexdigest()))
    union = set.union(*slow)
    return dict(kind=FORMAT, panel=grades["panel"], runs=trials, distinctSlow=len(union),
                slowTwice=sum(sum(i in s for s in slow)>=2 for i in union),
                slowEvery=len(set.intersection(*slow)))


def verify(report, baseline):
    first = baseline["trials"][1]
    runs = report["runs"]
    check(report["kind"] == FORMAT and report["panel"] == baseline["panel"]
          and baseline["part"] == "holdout" and len(runs) == 3
          and len({digest(r["log"]) for r in runs}) == 3
          and len({digest(r["order"]) for r in runs}) == 1
          and runs[0]["log"] == first["sha256"] and runs[0]["total"] == first["total"]
          and runs[0]["vectorSql"] == first["vectorSql"] and runs[0]["timing"] == first["timing"],
          "Different predictions or changed first run")
    outcomes = ("n","issued","first","hit","strictFirst","strictHit","clarify","abstained")
    n = first["total"]["issued"]
    for row in runs:
        numbers(row, ("over500","over1000"))
        numbers(row, ("maxMs",), True)
        memory(row["workers"], True)
        total = row["total"]
        numbers(total, ("p50Ms","p95Ms","p99Ms"), True)
        numbers(total, outcomes)
        sql = row["vectorSql"]
        check(row["build"] == first["build"] and all(total[k] == first["total"][k] for k in outcomes)
              and row["maxMs"] >= total["p99Ms"] >= total["p95Ms"] >= total["p50Ms"]
              and n >= row["over500"] >= row["over1000"]
              and ledger(sql) == sql and sql["count"] == n and sql["controls"] == 0,
              "Mixed versions, outcomes or budget")
        # The recorded quantiles use nearest rank and are rounded to .001 ms.
        # At exactly the threshold a sub-microsecond difference is unobservable.
        for label, value in (("over500",500), ("over1000",1000)):
            for samples, elapsed in ((50,total["p50Ms"]), (95,total["p95Ms"]),
                                     (99,total["p99Ms"]), (100,row["maxMs"])):
                lower = (samples*n+99)//100
                check(elapsed == value or ((elapsed > value) == (row[label] > n-lower)),
                      "Slow count conflicts with quantiles")
        check(set(row["timing"]) == set(PHASES), "Missing timing")
        for phase in row["timing"].values():
            numbers(phase, ("n",))
            numbers(phase, ("p50","p95","max"), True)
            check(phase["n"] == n and phase["p50"] <= phase["p95"] <= phase["max"],
                  "Incomplete phase timing")
    numbers(report, ("distinctSlow", "slowTwice", "slowEvery"))
    k = [r["over1000"] for r in runs]
    a,b,c = (report[t] for t in ("distinctSlow", "slowTwice", "slowEvery"))
    check(n >= a >= b >= c and a >= max(k) and min(k) >= c and sum(k) == a+b+c
          and all(b <= sum(k)-v-c for v in k),
          "Inconsistent overlap of slow requests")
    return [r["log"] for r in runs[1:]]


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path)
    p.add_argument("first_report", type=Path)
    p.add_argument("logs", type=Path, nargs=3)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    report = summarize(args.folder, args.logs)
    verify(report, read_json(args.first_report.read_bytes()))
    with args.out.open("x", encoding="utf8") as out:
        json.dump(report, out, indent=2, allow_nan=False)
        out.write("\n")
    print("Over one second", [r["over1000"] for r in report["runs"]],
          "distinct", report["distinctSlow"], "more than once", report["slowTwice"])
