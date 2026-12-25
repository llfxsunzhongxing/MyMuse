"""Measure how many *authorized* records share the clues in a frozen query.

This audit is separate from ranking and is never used as retriever input.
It reports ambiguity under the generator's primary topic, date, business ID,
dependency and literal prefix fields. Other evidence may still be available.
"""
import argparse
import random
from collections import Counter,defaultdict
import hashlib
import json
from pathlib import Path
import re

NUMBER=re.compile(r"\b[A-Z]{2}-\d{4}-\d{5}\b",re.ASCII)


def clues(q):
    s,kind=q["query"],q["category"]
    number=NUMBER.search(s)
    if kind=="no-answer":
        return ("unseen",s)
    if kind=="cross-scope-bait":
        return ("idTopic",number[0],s.split()[1])
    if kind=="exact-id":
        return ("id",number[0])
    if number and s.startswith('把'):
        return ("idTopic",number[0],s.split("相关")[0].removeprefix("把"))
    if kind=="specified-date":
        return ("dayTopic",s[:10],s.split("关于")[1].split("的记录")[0])
    if kind=="dependency":
        return ("dependencyTopic",s.split("依赖的上游记录")[0])
    if kind=="long-tail":
        return ("prefix",s.split("……")[0])
    if "「" in s:
        return ("prefix",s.split("「",1)[1].split("」",1)[0])
    if "之前记过" in s:
        return ("topic",s.split("之前记过",1)[1].split("的安排",1)[0])
    return ("topic",s.split("关于",1)[1].split("的那条",1)[0])


def version(r):
    return {"id":r["id"],"key":r["factKey"],"revision":r["revision"],"domain":r["domain"]}


def repair(path,qs,scope):
    """Replace only out-of-scope positives with same-category, same-domain
    examples. Choose them by reservoir sampling, without search outputs."""
    invalid=[q for q in qs if scope!=(q["owner"],q["agentId"])]
    if not all(q["answerable"] and q["category"] in ("long-tail","similar-entity","specified-date") for q in invalid):
        raise ValueError("Unexpected scope error, review before repairing")
    need=Counter((q["category"],q["domain"]) for q in invalid)
    held={v["key"] for q in qs for v in q["allowedVersions"]}
    seen=Counter()
    reservoir=defaultdict(list)
    siblings=defaultdict(list)
    rng=random.Random(20261225)
    if invalid:
        with path.open("rb") as f:
            for line in f:
                r=json.loads(line)
                if (r["owner"],r["agentId"])!=scope or r["status"]!="active":
                    continue
                group=siblings[(r["domain"],r["topic"])]
                if len(group)<6:
                    group.append(version(r))
                if r["factKey"] in held:
                    continue
                for category in ("long-tail","similar-entity","specified-date"):
                    if category=="long-tail" and r["lengthBucket"] not in ("long","xlong"):
                        continue
                    if category=="specified-date" and (r["depends"] or r["validFrom"][10:]>"T12:00:00.000Z"):
                        continue
                    key=(category,r["domain"])
                    if not need[key]:
                        continue
                    seen[key]+=1
                    k=seen[key]-1 if seen[key]<=need[key] else rng.randrange(seen[key])
                    if k<need[key]:
                        if k==len(reservoir[key]):
                            reservoir[key].append(r)
                        else:
                            reservoir[key][k]=r
    fixed=[]
    for q in qs:
        if (q["owner"],q["agentId"])==scope:
            fixed.append(q)
            continue
        kind=q["category"]
        r=reservoir[(kind,q["domain"])].pop()
        val=r["value"]
        if kind=="long-tail":
            question=val[:28]+"……这段记录最后提到什么？"
            evidence=[val[-16:]]
            exclude=[]
        elif kind=="specified-date":
            date=r["validFrom"][:10]
            question=f"{date} 当天关于{r['topic']}的记录是什么？"
            evidence=[r["businessId"]]
            exclude=[]
            q={**q,"validAt":date+"T12:00:00.000Z"}
        else:
            question=f"同样是{r['topic']}，与「{val[:22]}」对应的那条记录是什么？"
            evidence=[r["businessId"]]
            exclude=[v for v in siblings[(r["domain"],r["topic"])] if v["key"]!=r["factKey"]][:5]
            if not exclude:
                raise ValueError("No scoped distractors")
        fixed.append({**q,"query":question,"allowedVersions":[version(r)],"mustExcludeVersions":exclude,
                      "acceptableAliases":r["aliases"],"requiredEvidence":evidence,"owner":scope[0],"agentId":scope[1]})
    if len(fixed)!=len(qs) or any(scope!=(q["owner"],q["agentId"]) for q in fixed):
        raise ValueError("Repair coverage mismatch")
    return fixed


def audit(path,n,correct=False):
    expected=int(path.name.split("-")[2])
    raw=path.with_name(path.name.replace("corpus-","queries-")).read_bytes()
    qs=[json.loads(line) for line in raw.splitlines()[:n]]
    if len(qs)!=n:
        raise ValueError("Missing questions")
    scope=("scale-user","default")
    corrected=repair(path,qs,scope) if correct else []
    keys={clues(q) for q in qs+corrected}
    sizes={len(k[1]) for k in keys if k[0]=="prefix"}
    counts=Counter()
    observed=0
    digest=hashlib.sha256()
    with path.open("rb") as f:
        for line in f:
            digest.update(line)
            r=json.loads(line)
            if scope!=(r["owner"],r["agentId"]):
                continue
            if r["status"]!="active":
                raise ValueError("Not the active capacity suite")
            observed+=1
            topic=r["topic"]
            groups=[("topic",topic),("id",r["businessId"]),("idTopic",r["businessId"],topic),
                  ("dayTopic",r["validFrom"][:10],topic)]
            if r["depends"]:
                groups.append(("dependencyTopic",topic))
            groups.extend(("prefix",r["value"][:i]) for i in sizes)
            for k in groups:
                if k in keys:
                    counts[k]+=1
    if observed!=expected:
        raise ValueError("Capacity mismatch")
    def summarize(queries):
        groups=defaultdict(Counter)
        labels=defaultdict(set)
        outside=0
        for q in queries:
            if scope!=(q["owner"],q["agentId"]):
                outside+=1
                groups[q["category"]]["wrongScope"]+=1
                continue
            key=clues(q)
            if key[0]=="unseen":
                continue
            count=counts[key]
            if q["answerable"] and not count:
                raise ValueError("Missing target group "+q["id"])
            labels[q["query"]].add(tuple((v["key"],v["revision"]) for v in q["allowedVersions"]))
            kind=q["category"]
            groups[kind]["n"]+=1
            groups[kind]["zero" if not count else "unique" if count==1 else "twoToEight" if count<=8 else "overEight"]+=1
            groups[kind]["max"]=max(groups[kind]["max"],count)
        return {"n":len(queries),"wrongScope":outside,"groups":groups,
                "identicalQuestionsDifferentLabels":sum(len(v)>1 for v in labels.values())}
    extra={}
    if correct:
        dst=path.with_name(path.name.replace("corpus-","scoped-queries-"))
        raw2=b"".join((json.dumps(q,ensure_ascii=False,separators=(",",":"))+"\n").encode() for q in corrected)
        extra={"corrected":summarize(corrected),"fixedDigest":hashlib.sha256(raw2).hexdigest(),
               "replaced":sum(a!=b for a,b in zip(qs,corrected,strict=True)),"seed":20261225}
        with dst.open("xb") as fp:
            fp.write(raw2)
    return {**extra,"facts":observed,"synthetic":True,"corpus":digest.hexdigest(),"queries":hashlib.sha256(raw).hexdigest(),
            "all":summarize(qs),"first320":summarize(qs[:320])}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("corpus",type=Path)
    parser.add_argument("report",type=Path)
    parser.add_argument("--samples",type=int,default=1200)
    parser.add_argument("--repair",action="store_true")
    args=parser.parse_args()
    if not re.fullmatch(r"corpus-capacity-[0-9]+-s[0-9]+\.jsonl",args.corpus.name) or args.report.exists():
        parser.error("Expected an existing synthetic corpus and a fresh report")
    result=audit(args.corpus,args.samples,args.repair)
    with args.report.open("x",encoding="utf-8") as stream:
        json.dump(result,stream,indent=2)
        stream.write("\n")
    print(json.dumps(result["all"]))
