"""Compare full-scope ANN, exact hybrid and real HTTP on the same build.

The public report contains only bounded numeric aggregates, known enum values and
digests. It never copies query text, raw labels, URLs or exception messages.
"""
import argparse
from datetime import datetime
import hashlib
import json
from math import isclose, isfinite
from pathlib import Path
import re


SIZES = {"10k":10000, "100k":100000, "100kv4":100000, "300k":300000, "1m":1000000}
GROUPS = ("paraphrase", "exact-id", "long-tail", "similar-entity",
          "specified-date", "dependency", "no-answer", "cross-scope-bait")
COUNTS = ("n", "common", "denominator", "answerable", "hit", "first",
          "completeEvidence", "exactComplete", "empty", "exact", "ambiguous",
          "negative", "negativeSuggestions", "abstainedPositive", "shortDense", "forbidden")
LIMITS = {100000: (97,1,300,1200,2000), 1000000:(95,2,600,2000,5000)}
BGE = "d428de4fa22599a07eb3ed7bea96e9f816b6f3b04940eb61a992e69a7b3bd7fd"


def check(ok, name):
    if not ok:
        raise ValueError(name)


def numbers(row, keys, allow_float=False):
    result = {}
    for key in keys:
        x = row[key]
        check((type(x) is int or (allow_float and type(x) is float)) and
              isfinite(x) and x >= 0, "Invalid count or time for "+key)
        result[key] = x
    return result


def digest(value, length=64):
    check(re.fullmatch("[a-f0-9]{"+str(length)+"}", value) is not None, "Invalid digest")
    return value


def log(path):
    raw = path.read_bytes()
    return ([json.loads(line) for line in raw.splitlines() if line.startswith(b"{")],
            hashlib.sha256(raw).hexdigest())


def one(rows, key):
    part = [s for s in rows if s.get("stage")==key]
    check(len(part)==1, "Missing or duplicated "+key)
    return part[0]


def version(row):
    v = row["build"]
    out = {"revision":digest(v["revision"],40), "searchHash": digest(v["searchHash"])}
    for name in ("pg", "node", "vector"):
        check(re.fullmatch(r"\d{1,8}(?:\.\d{1,4}){0,3}", v[name]), "Runtime version")
        out[name]=v[name]
    check(v["backend"]=="ivfflat" and v["exact"] is False and v["allowWidening"] is True,
          "Expected bounded ANN")
    check(type(v.get("wakeOnCommit")) is bool, "Missing consumer wake setting")
    return {**out,"wakeOnCommit":v["wakeOnCommit"],"backend":"ivfflat",
            **numbers(v,("probes","candidates"))}


def measures(row):
    raw = numbers(row, COUNTS)
    p, n = row["answerable"], row["negative"]
    rr = numbers(row, ("mrr",), True)["mrr"]
    check(p+n==row["n"] and row["common"]<=row["denominator"]==10*row["n"] and
          row["first"]<=row["hit"]<=p and row["completeEvidence"]<=row["hit"] and
          row["exactComplete"]<=row["exact"]<=p and row["negativeSuggestions"]<=n and
          row["abstainedPositive"]+row["hit"]<=p and
          row["empty"]==row["abstainedPositive"]+n-row["negativeSuggestions"] and
          row["first"]<=rr<=row["hit"] and
          max(row[k] for k in ("ambiguous","shortDense","forbidden"))<=row["n"],
          "Inconsistent denominators")
    return {**raw, "mrr":rr/p if p else None}


def timeout_ledger(rows):
    """Count diagnostic replays without exposing the per-question identifiers."""
    ledger = numbers(one(rows, "end")["retries"], ("live", "control"))
    seen = set()
    counts = dict.fromkeys(ledger, 0)
    for row in rows:
        if row.get("stage") != "timeout":
            continue
        index = row["count"]
        check(type(index) is int and 0 <= index < 1200 and index not in seen and
              row["path"] in counts, "Invalid or repeated timeout")
        seen.add(index)
        counts[row["path"]] += 1
    check(counts == ledger, "Missing cancellation evidence")
    return counts


def suite(rows, size, assisted, *, diagnostic=False):
    start, end = one(rows,"start"),one(rows,"end")
    if diagnostic:
        check(size == "1m" and not assisted, "Unexpected diagnostic scale or panel")
        timeout_ledger(rows)
    else:
        check("retries" not in end and not any(s.get("stage") == "timeout" for s in rows),
              "Diagnostic must remain separate from capacity acceptance")
    mode = "hybrid-diagnostic" if diagnostic else "hybrid"
    check(rows[-1] is end and start["mode"]==mode and end["index"]=="ivfflat"
          and end["suite"]==("scoped-assisted" if assisted else "scoped")
          and start["size"]==size==end["size"] and start["n"]==end["n"]==1200
          and start["model"]==end["model"]==BGE and start["sha"]==end["queryHash"]
          and end["method"]=="halfvec-f64-cosine/round12/fact-max/revision-desc",
          "Unexpected scope or oracle")
    build = version(start)
    check(int(end["probes"])==build["probes"] and int(end["candidates"])==build["candidates"],
          "Plan configuration mismatch")
    groups, total = end["groups"],end["total"]
    check(set(groups)==set(GROUPS) and all(groups[g]["n"]==150 and
          groups[g]["answerable"]==(0 if g in GROUPS[-2:] else 150) for g in GROUPS),
          "Expected eight strata")
    check(all(total[k]==sum(g[k] for g in groups.values()) for k in COUNTS)
          and isclose(total["mrr"],sum(g["mrr"] for g in groups.values())),
          "Stratified count mismatch")
    recall=total["common"]/total["denominator"]
    loss=(total["exact"]-total["hit"])/total["answerable"]
    check(isclose(end["recall"],recall) and isclose(end["loss"],loss), "Incorrect rates")
    evidence=numbers(end["evidence"],("checked","labels","distinctKeys","missingOrStale",
                    "dayCandidates","wrongDay","excludedAlternatives","complete"))
    check(evidence["labels"]==1200 and evidence["complete"]==total["completeEvidence"]
          and evidence["checked"]>=evidence["complete"] and evidence["wrongDay"]<=evidence["dayCandidates"]
          and 1<=end["unique"]<=1200,"Incomplete evidence check")
    return build, {"queryHash":digest(end["queryHash"]),"recall10":recall,"hit8Loss":loss,
          **numbers(end,("unique","directChecks","widened")),
          **numbers(end,("seconds",),True),
          "overall":measures(total),"groups":{k:measures(groups[k]) for k in GROUPS},
          "evidence":evidence}


def timings(row):
    n = numbers(row,("n",))["n"]
    values = numbers(row,("p50","p95","max"),True)
    check(n>0 and 0<row["p50"]<=row["p95"]<=row["max"], "Incomplete timings")
    if n>=100 and row.get("p99") is not None:
        values.update(numbers(row, ("p99",), True))
        check(values["p95"]<=values["p99"]<=values["max"], "Invalid P99")
    return {"n":n,**values}


def http(rows, size, query_hash):
    intro, ready, cold, last = [one(rows,k) for k in ("open","ready","cold","end")]
    check(rows[-1] is last and intro["count"]==SIZES[size] and intro["suite"]=="scoped"
          and intro["size"]==last["size"]==size and intro["sha256"]==query_hash,
          "Wrong HTTP scope")
    inventory=ready["inventory"]
    check(inventory["facts"]==SIZES[size] and inventory["model"]==BGE and
          inventory["chunks"]>=SIZES[size], "Incomplete live inventory")
    check("memory_bounded_ivf" in cold["indexes"],"Cold plan did not use IVFFlat")
    runs=[row for row in rows if row["stage"]=="http"]
    check([row["concurrency"] for row in runs]==[1,8] and intro["samples"]>=96 and
          all(row["ms"]["n"]==intro["samples"] for row in runs), "Missing hot HTTP samples")
    check(last["accepted"]["n"]==last["visible"]["n"]>=24 and
          last["issued"]>=intro["samples"]*2+2*last["visible"]["n"]+8
          and last["paused"]<=last["issued"], "Missing visibility samples")
    stamp=datetime.fromisoformat(intro["at"].replace("Z","+00:00"))
    check(stamp.tzinfo is not None and int(inventory["bytes"])>0, "Missing HTTP metadata")
    return version(ready),{"at":stamp.isoformat(), **numbers(inventory,("facts","chunks")),
        "databaseBytes":int(inventory["bytes"]),**numbers(intro,("appMs",),True),
        **numbers(ready,("prepareMs",),True),**numbers(cold,("coldMs",),True),
        **numbers(last,("issued","errors","degraded","paused","peak","maxCandidates",
                   "crossScope","outstanding","stale")),**numbers(last,("seconds",),True),
        "concurrency1":timings(runs[0]["ms"]),"concurrency8":timings(runs[1]["ms"]),
        "visible":timings(last["visible"]),"accepted":timings(last["accepted"])}


def grade(raw, assisted, live):
    size=one(raw,"start")["size"]
    check(size in SIZES, "Unexpected scale")
    a,plain=suite(raw,size,False)
    b,aided=suite(assisted,size,True)
    c,observed=http(live,size,plain["queryHash"])
    check(a==b==c and plain["queryHash"]!=aided["queryHash"], "Different runtime or repeated probe set")
    gates={"noHttpFaults":not any(observed[k] for k in
           ("errors","degraded","crossScope","outstanding","stale"))}
    limits=LIMITS.get(SIZES[size])
    if limits:
        recall,loss,single,multi,visible=limits
        gates.update(singleP95=observed["concurrency1"]["p95"]<=single,
                     concurrentP95=observed["concurrency8"]["p95"]<=multi,
                     visibleP95=observed["visible"]["p95"]<=visible)
    for label,report in (("plain",plain),("assisted",aided)):
        totals=report["overall"]
        gates[label+"Safe"]=(totals["forbidden"]==0 and
            not any(report["evidence"][k] for k in ("wrongDay","missingOrStale")))
        if limits:
            gates[label+"Recall"]=(totals["common"]*100>=recall*totals["denominator"])
            gates[label+"HitLoss"]=(totals["exact"]-totals["hit"])*100<=loss*totals["answerable"]
    return {"size":size,"build":a,"bge":BGE,"plain":plain,"assisted":aided,"http":observed,
            "gates":gates,"performanceTarget":bool(limits),"passed":all(gates.values())}


def local_triplet(paths):
    """Recreate one small-scope report from three logs and their worker observations."""
    from verify_batches import memory
    from verify_million import ledger, read_json
    from run_window import run_number

    ids = []
    for item, prefix in zip(paths, ("quality", "quality", "http"), strict=True):
        name = re.fullmatch(prefix+r"([1-9][0-9]*)\.log", item.name)
        check(name and item.parent.resolve() == paths[0].parent.resolve(),
              "Use a single local report directory and numbered logs")
        ids.append(run_number(int(name[1])))
    check(ids[1] == ids[0] + 1 and len(set(ids)) == 3, "Use distinct original log numbers")
    files = [log(path) for path in paths]
    result = grade(*(rows for rows, _ in files))
    check(result["size"] in ("10k", "100kv4"), "Use the six-stage protocol for the million run")
    result.update(sourceDigests=[sha for _, sha in files], qualityRuns=ids[:2], httpRun=ids[2],
                  sql=[ledger(rows[-1]["vectorSql"]) for rows, _ in files],
                  workers=[memory(read_json(p.with_suffix(".memory.json").read_bytes()), True)
                           for p in paths])
    return result


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    for key in ("plain","assisted","http"):
        p.add_argument(key,type=Path)
    p.add_argument("--out",type=Path,required=True)
    p.add_argument("--small-workers", action="store_true",
                   help="Include SQL and shared-host worker observations for 10k or 100kv4")
    args=p.parse_args()
    paths = (args.plain, args.assisted, args.http)
    if args.small_workers:
        result = local_triplet(paths)
    else:
        files=[log(path) for path in paths]
        result=grade(*(rows for rows,_ in files))
        result["sourceDigests"]=[sha for _,sha in files]
    with args.out.open("x", encoding="utf8") as f:
        json.dump(result,f,indent=2,ensure_ascii=False,allow_nan=False)
        f.write("\n")
    print(json.dumps({k:result[k] for k in ("size","gates","passed")}))
    raise SystemExit(0 if result["passed"] else 1)
