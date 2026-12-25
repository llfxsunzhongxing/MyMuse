"""Read one synthetic PG soak. Never sum durations or hide an aborted run."""
import argparse
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
from statistics import median


def rows(path):
    for raw in path.read_bytes().splitlines():
        # Node warnings are not evidence. A broken JSON record is an error.
        if raw.startswith(b"{"):
            row = json.loads(raw)
            if isinstance(row, dict):
                yield row


def metric(data, key, divisor=1):
    values = [r[key]/divisor for r in data if r.get(key) is not None]
    if not values:
        return None
    if any(not math.isfinite(v) or v < 0 for v in values):
        raise ValueError(f"bad value: {key}")
    ordered = sorted(values)
    return {"samples":len(values), "min":round(min(values), 3),
            "median":round(median(values), 3), "p95":round(ordered[math.ceil(.95*len(values))-1], 3),
            "max":round(max(values), 3), "last":round(values[-1], 3)}


def epoch(value):
    return datetime.fromisoformat(value.replace("Z","+00:00")).timestamp()


def grade(log, target, host=None):
    data=list(rows(log))
    begins=[r for r in data if "startedAt" in r]
    if len(begins)!=1:
        raise ValueError("one start required")
    begin=begins[0]
    samples=[r for r in data if "elapsed" in r]
    finals=[r for r in data if "endedAt" in r]
    if len(finals)>1:
        raise ValueError("multiple independent windows")
    if not samples:
        raise ValueError("no samples")
    final=finals[0] if finals else {}
    start=epoch(begin["startedAt"])
    stop=epoch(final.get("endedAt",samples[-1]["at"]))
    points=[start]+[epoch(r["at"]) for r in samples]+[stop]
    gaps=[b-a for a,b in zip(points,points[1:])]
    if min(gaps)<0 or any(b["elapsed"]<=a["elapsed"] or b["requests"]<a["requests"]
                           or b["writes"]<a["writes"] for a,b in zip(samples,samples[1:])):
        raise ValueError("non-monotone clock or counters")
    gap_ms=final.get("offlineMs",samples[-1].get("offlineMs",0))
    duration=min(stop-start,final.get("seconds",samples[-1]["elapsed"]))
    effective=max(0,duration-gap_ms/1000)
    report={
        "run":log.stem, "logSha256":hashlib.sha256(log.read_bytes()).hexdigest(),
        "build":begin.get("revision"),"metrics":begin.get("metrics","array"),"setup":begin.get("setup"),"targetSeconds":target, "configuredSeconds":begin["seconds"],
        "startedAt":begin["startedAt"],"endedAt":final.get("endedAt"),"lastSample":samples[-1]["at"],
        "closed":final.get("terminatedCleanly",False), "schema":begin.get("schema",1),
        "wallSeconds":round(stop-start,3), "observedSeconds":round(duration,3),
        "effectiveSeconds":round(effective,3), "maxSnapshotInterval":round(max(gaps),3),
        "maxRoundGapMs":final.get("maxGapMs",samples[-1].get("maxGapMs")),
        "offlineMs":gap_ms,"bursts":begin["bursts"],"intervalMs":begin["interval"],
        "samples":len(samples), "lastCounters":{k:samples[-1][k] for k in
            ("requests","readsStarted","writes","degraded","backlog","sentinels","burstRounds")
            if k in samples[-1]},
        "resources":{k:metric(samples,source,scale) for k,source,scale in (
            ("rssMiB","rss",2**20),("heapMiB","heapBytes",2**20),("externalMiB","externalBytes",2**20),
            ("freeMiB","osFreeBytes",2**20),("backlog","backlog",1),
            ("heapTotalMiB","heapTotalBytes",2**20),("arrayBufferMiB","arrayBufferBytes",2**20),
            ("nativeContexts","nativeContexts",1),("activeResources","activeResources",1))},
    }
    if host:
        h=[r for r in rows(host) if start<=epoch(r["at"])<=stop]
        intervals=[start]+[epoch(r["at"]) for r in h]+[stop]
        report["host"]={"samples":len(h), "maxGapSeconds":round(max(b-a for a,b in zip(intervals, intervals[1:])),2),
                        **{k:metric(h,k) for k in ("freeMiB","freeGiB","committedPct","pagesInPerSec",
                                                 "pagesOutPerSec","diskQueue","cpuPct")}}
    if not report["closed"]:
        return {**report, "passed":False, "reason":"No verified final reconciliation"}
    # Warmup is separate from steady state. Show all quarter medians,
    # independent of the heap collector's most recent pause.
    warm=min(900,duration/5)
    quarters=[[r for r in samples if i <= (r["elapsed"]-warm)*4/(duration-warm) < i+1]
              for i in range(4)]
    trend={k:[round(median([r[k] for r in q])/2**20,3) if q else None for q in quarters]
           for k in ("rss","heapBytes","externalBytes")}
    def monotonic(values):
        return None not in values and all(b>a for a,b in zip(values,values[1:]))
    counters=final.get("counters",{})
    total=final["readsStarted"]
    errors=sum(counters.get(k,0) for k in ("timeout","rateLimited","serverError"))
    qdelay=final["longestBacklogMs"]
    burstWindows=set()
    previous=0
    for r in samples:
        if r["burstRounds"]>previous:
            burstWindows.add(int(r["elapsed"]//900))
        previous=r["burstRounds"]
    head=final["trend"]["firstP95"]
    tail=final["trend"]["lastP95"]
    # Visibility is measured after every committed change. Setup, final
    # retraction and the comparison read are outside this window.
    written=final["visibleMs"]["n"]
    timings=all(abs(epoch(r["at"])-start-r["elapsed"])<3 for r in samples)
    accounting=all(r["requests"]==r.get("readsStarted")==sum(r.get("counters",{}).values())
                   and r["requests"]==4*r["writes"]+r["sentinels"]
                   and 0<=r["writes"]<=written and 0<=r["requests"]<=total
                   and all(isinstance(n,int) and n>=0 for n in r["counters"].values())
                   for r in samples)
    setup=begin.get("setup") or {}
    gates={
        "duration":effective>=target and begin["seconds"]>=target,
        "warmup":not setup.get("warmup") or (
            setup["warmSeconds"]>=setup["warmup"] and setup["warmRounds"]>0
            and setup["observedChanges"]==setup["warmRounds"]+3
            and setup["readsStarted"]==4*setup["warmRounds"]+1 and setup["degraded"]==0),
        "traceable":begin.get("schema")==2 and len(begin.get("revision") or "")==40,
        "timeAlignment":timings and abs(stop-start-final["seconds"])<3,
        "steadySamples":len(samples)>=math.floor(duration/34) and max(gaps)<60,
        "noOfflineGap":gap_ms==0 and max(gaps)<60 and report["maxRoundGapMs"]<=30000,
        "noUncountedRequests":total==final["httpMs"]["n"]==sum(counters.values()) and total>0
            and accounting and total==4*written+final["sentinels"]
            and set(counters)=={"ok","timeout","serverError","rateLimited"}
            and all(isinstance(n,int) and n>=0 for n in counters.values()),
        "unexpectedBelowPointOnePercent":errors*1000<total,
        "noRateLimit":counters.get("rateLimited",0)==0,
        "noDegradation":final["degraded"]==0,
        "sentinels":final["sentinels"]>=max(0,math.ceil(begin["seconds"]/600)-1),
        "stageSettings":target!=7200 or begin["bursts"],
        "burstCoverage":not begin["bursts"] or set(range(1,math.ceil(begin["seconds"]/900))).issubset(burstWindows),
        "noLostWrites":final["reconciliation"]=={"backlog":0,"orphan":0,"active":0}
            and final["simulatedWrites"]==1 and final["retracted"],
        "isolation":final["outsideHits"]==final["siblingHits"]==0,
        "startup":all(final[k] for k in ("futureHidden","legacyMigration","repairedTwice",
                                          "exactChecked","unchangedPrefixChecked")),
        "p95Drift":bool(head and tail and tail<=1.2*head),
        "backlog":qdelay<300000 and samples[-1]["backlog"]==0,
        "memoryNeedsNoReview":all(quarters) and not any(monotonic(trend[k]) for k in ("rss","heapBytes")),
    }
    if target>=28800:
        gates["hostSampling"]=bool(host and report["host"]["maxGapSeconds"]<90 and
          report["host"]["samples"]>=math.floor(duration/32) and min(intervals[i+1]-t for i,t in enumerate(intervals[:-1]))>=0 and
          all(report["host"].get(key) for key in ("freeMiB","freeGiB","cpuPct","diskQueue","pagesInPerSec")))
    return {**report,"gates":gates,"quarterMediansMiB":trend,
            "writes":written, "visibilityPerWrite":written*4+final["sentinels"]==total,
            "requests":total,"httpRps":round(total/duration,3),"unexpected":errors,
            "unexpectedRate":errors/total if total else None,
            "summary":{k:final[k] for k in ("trend","httpMs","visibleMs","counters","reconciliation",
                      "longestBacklogMs","degraded","paused","sentinels","simulatedWrites","burstRounds") if k in final},
            "passed":all(gates.values())}


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("log",type=Path)
    p.add_argument("--host",type=Path)
    p.add_argument("--target",type=int,required=True)
    p.add_argument("--output",type=Path)
    args=p.parse_args()
    if not 120<=args.target<=86400:
        p.error("Invalid target")
    score=grade(args.log,args.target,args.host)
    if args.output:
        with args.output.open("x",encoding="utf-8") as out:
            json.dump(score,out,indent=2,ensure_ascii=False)
            out.write("\n")
    print(json.dumps({k:score[k] for k in ("run","effectiveSeconds","passed","gates","reason") if k in score}))
    raise SystemExit(0 if score["passed"] else 1)
