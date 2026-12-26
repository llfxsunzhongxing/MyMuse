"""Audit the isolated storage-level load matrix. Do not award HTTP or ANN gates."""
import argparse
import collections
import hashlib
import json
import math
import re
from datetime import datetime
from pathlib import Path

SCENARIOS=("readHeavy","dailyMixed","writeHeavy","hotspot","multiTenant","longText")
LEVELS=(1,4,8,16,32)
POSITIONS=("head","middle","end","boundary","repeated")
CATEGORIES=("ok","conflict409","timeout","serverError","degraded")


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def number(x):
    return isinstance(x,(int,float)) and not isinstance(x,bool) and math.isfinite(x) and x>=0


def audit_level(stage, concurrency, t, duration, rate, sample_ms, measured):
    need(t["concurrency"]==concurrency and t["durationMs"]==duration,"Mislabeled level")
    timing=(datetime.fromisoformat(t["finishedAt"])-datetime.fromisoformat(t["startedAt"])).total_seconds()
    tolerance=1000/rate+5 if rate else 10
    need(t["sampledMs"]+tolerance>=duration and timing*1000+10>=t["sampledMs"],"Too short")
    need(not t["arrivalOverflow"] and t["requests"]==t["scheduled"]>0,"Missing requests")
    if rate:
        need(math.ceil(duration*rate/1000)==t["scheduled"],"Wrong arrival count")
    result=t["statuses"]
    need(set(result)==set(CATEGORIES) and all(type(v) is int and v>=0 for v in result.values()),
         "Status schema")
    need(result["ok"]+result["conflict409"]==sum(result.values())==t["requests"],"Request failed")
    need(t["reads"]+t["writes"]==t["requests"] and
         t["factsAccepted"]+t["taskAccepted"]+result["conflict409"]==t["writes"],
         "Write accounting")
    need(0<=t["taskAccepted"]<=t["taskAttempts"]<=t["writes"],"CAS accounting")
    for field,count in [("plannedToFinish","requests"),("readLatency","reads"),("writeLatency","writes")]:
        latency=t[field]
        need(latency["count"]==t[count],"Latency denominator")
        if t[count]:
            quantiles=[latency[k] for k in ("p50Ms","p95Ms","maxMs")]
            need(all(map(number,quantiles)) and sorted(quantiles)==quantiles,"Bad quantiles")
    need(min(t["freeBefore"],t["freeAfter"])>=15,"Disk reserve")
    need(t["consumerErrors"]==0 and t["backlog"]["end"]==0,"Undrained queue")
    database=t["database"]
    need(database and not database["deadlocks"],"Missing PG stats or deadlock")
    stats=t["resources"]
    need(stats["samples"]==len(stats["history"]) and
         (duration<=2*sample_ms or stats["samples"]>=duration//sample_ms-1),"Sampling gap")
    need(t["maxGapMs"]<=max(5000,sample_ms*3),"Interrupted level")
    flags=t["assertions"]
    need(all(flags[k]==0 for k in ("leaks","staleAdopted","lostUpdates","scopedMismatch")),"Safety failure")
    if stage=="multiTenant":
        need(t["execution"]==dict(dispatches=4,scopeChangesRejected=4,retries=4,duplicates=0) and
             flags["duplicateExternalWrites"]==0,"Incomplete receipt ledger")
    else:
        need(t["execution"] is None and flags["duplicateExternalWrites"] is None,
             "Unexpected execution evidence")
    if stage=="hotspot" and measured:
        need(t["taskAccepted"] and t["factsAccepted"],"Did not exercise both CAS paths")
    if stage=="longText":
        checks=flags["byPosition"]
        need(set(checks)==set(POSITIONS) and all(x["hits"]==x["n"] for x in checks.values()),
             "Long text failure")
        need(sum(x["n"] for x in checks.values())==flags["longTextHits"]==flags["longTextQueries"],
             "Position denominators")
        if measured:
            need(all(x["n"]>0 for x in checks.values()),"Missing positions")


def assess(report, kind):
    need(report["environment"]["storage"]=="postgresql:isolated-pgvector" and report["ann"]=="mock",
         "Expected isolated storage and a stub vector service")
    need(re.fullmatch("[0-9a-f]{40}",report["revision"]), "Revision")
    cfg=report["config"]
    need("coordination" not in cfg,"Do not mix coordinated runs with the load matrix")
    fixed=kind in ("paced","paced-smoke")
    smoke=kind.endswith("smoke")
    names=("dailyMixed","hotspot") if fixed else SCENARIOS
    levels=(8,) if fixed else LEVELS
    rate=cfg["rateLimit"]
    need((rate>0 if fixed else rate==0) and tuple(cfg["scenarios"])==names and
         set(report["results"])==set(names) and tuple(cfg["concurrencyLevels"])==levels,
         "Incomplete matrix")
    warmup,duration=cfg["warmupMs"],cfg["perLevelMs"]
    need(warmup>0 and duration>0 and (smoke or (warmup>=120000 and 300000<=duration<=600000)),
         "Invalid durations")
    need(0<cfg["sampleIntervalMs"]<=30000,"Sampling interval")
    output=[]
    totals=collections.Counter()
    last=None
    for name in names:
        data=report["results"][name]
        n=len(levels)
        need(len(data["warmups"])==len(data["levels"])==n,"Missing levels")
        need(data["reconcileOk"] and data["scopes"]==(4 if name=="multiTenant" else 1) and
             len(data["reconcile"])==n*data["scopes"] and
             all(row["ok"] and row["actual"]==row["expected"]>0 for row in data["reconcile"]),
             "Projection reconciliation failed")
        for i,c in enumerate(levels):
            for field,d in [("warmups",warmup),("levels",duration)]:
                t=data[field][i]
                start=datetime.fromisoformat(t["startedAt"])
                need(last is None or start>=last,"Overlapping intervals")
                last=datetime.fromisoformat(t["finishedAt"])
                audit_level(name,c,t,d,rate,cfg["sampleIntervalMs"],field=="levels")
            totals.update(t["statuses"])
            totals.update({k:t[k] for k in ("requests","reads","writes","taskAccepted","factsAccepted",
                          "retries409","pausedReads","staleRejected","consumerErrors","lateReads","lateWrites")})
            cell={k:v for k,v in t.items() if k!="resources"}
            cell["resources"]={k:v for k,v in t["resources"].items() if k!="history"}
            cell["scenario"]=name
            output.append(cell)
    return {"kind":kind,"revision":report["revision"],"environment":report["environment"],
            "elapsedMs":report["elapsedMs"],"config":cfg,"external":"simulated","ann":"mock",
            "smoke":smoke,"pass":not smoke,"verified":True,"totals":dict(totals),"cells":output}


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("report",type=Path)
    p.add_argument("--out",type=Path,required=True)
    p.add_argument("--kind",choices=["smoke","paced-smoke","matrix","paced"],required=True)
    args=p.parse_args()
    raw=args.report.read_bytes()
    summary=assess(json.loads(raw),args.kind)
    summary["sha256"]=hashlib.sha256(raw).hexdigest()
    with args.out.open("x",encoding="utf-8") as stream:
        json.dump(summary,stream,indent=2)
        stream.write("\n")
    print(json.dumps({"pass":summary["pass"],"cells":len(summary["cells"]),"totals":summary["totals"]}))
