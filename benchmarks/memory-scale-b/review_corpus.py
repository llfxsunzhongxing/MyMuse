"""Local aggregate QA of synthetic benchmark texts. Never exports the sampled notes.

Combines seeded stratified review (>=30 per domain) with a full pass over
business numbers, topics, duplicate clauses, date ranges, and length limits.
Not a human plausibility rating.
"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import random
import re

RANGES = {"short": (10,60), "medium": (61,180), "long": (181,400), "xlong": (401,600)}
ID = re.compile(r"[A-Z]{2}-\d{4}-\d{5}")
SEED = 20261225
DOMAINS = {"schedule","expense","travel","project","health","family","shopping","learning"}
ISSUES = {
    "repeatedClause", "mixedBusinessNumber", "missingTopic", "mismatchedLength",
    "unknownPlaceholder", "malformedPhrase", "samePerson", "invalidRange", "partialNumber",
}


def faults(r):
    body=r["value"]
    parts=[p.strip() for p in body.split("；")]
    lo,hi=RANGES[r["lengthBucket"]]
    flags=set()
    if len(parts)!=len(set(parts)):
        flags.add("repeatedClause")
    if set(ID.findall(body))-{r["businessId"]}:
        flags.add("mixedBusinessNumber")
    if r["topic"] not in body:
        flags.add("missingTopic")
    if not lo<=len(body)<=hi:
        flags.add("mismatchedLength")
    if "{" in body or "}" in body or not all(parts):
        flags.add("unknownPlaceholder")
    if re.search(r"内内|恢复前内|的不能剧烈运动已恢复|的暂时不能骑车已恢复|每周20\d\d-|当前优先级(?:请|需|参会人|会议室|读书笔记)|已于[\d-]+提交，当前未提交",body):
        flags.add("malformedPhrase")
    if re.search(r"([\u4e00-\u9fff]{2,3})(?:请|让|的(?:姐姐|哥哥|母亲|父亲|同事|邻居|表妹|室友)是)\1",body):
        flags.add("samePerson")
    if r.get("validUntil") and r["validUntil"]<=r["validFrom"]:
        flags.add("invalidRange")
    if re.search(r"[A-Z]{2}-(?:\d{0,4}|\d{4}-\d{0,4})$",body):
        flags.add("partialNumber")
    return flags


def examine(source):
    if not re.fullmatch(r"corpus-(capacity|history)-\d+-s\d+\.jsonl",source.name):
        raise ValueError("Expected synthetic corpus")
    manifest=json.loads(source.with_name(source.name.replace("corpus-","manifest-").replace(".jsonl",".json")).read_bytes())
    with source.open("rb") as corpus:
        return scan(corpus,manifest)


def scan(corpus,manifest):
    h=sha256()
    groups=defaultdict(Counter)
    counters=Counter()
    seen=Counter()
    review=defaultdict(list)
    rng=random.Random(SEED)
    templates=Counter()
    for ix,raw in enumerate(corpus,1):
        h.update(raw)
        r=json.loads(raw)
        if r["owner"]=="bait-user":
            counters["bait"]+=1
            continue
        issues=faults(r)
        d=r["domain"]
        templates[r["templateId"]]+=1
        seen[d]+=1
        for dest in [groups[d],counters]:
            dest.update(issues)
            dest["checked"]+=1
            dest["anyIssue"]+=int(bool(issues))
            dest["near"]+=int(r["intentionalNearDuplicate"])
            dest["nearWithIssue"]+=int(r["intentionalNearDuplicate"] and bool(issues))
        if len(review[d])<30:
            review[d].append((r["id"],issues))
        else:
            j=rng.randrange(seen[d])
            if j<30:
                review[d][j]=(r["id"],issues)
    if manifest["corpusSha256"]!=h.hexdigest() or set(review)!=DOMAINS:
        raise ValueError("Unexpected digest or domains")
    if any(len(group)!=30 for group in review.values()):
        raise ValueError("Not enough independent records in one domain")
    sample={}
    for domain,group in review.items():
        issues=Counter(flag for _,flags in group for flag in flags)
        sample[domain]=dict(checked=len(group),anyIssue=sum(bool(fs) for _,fs in group),**issues)
    return {"seed":SEED,"corpusSeed":manifest["seed"],"mode":manifest["mode"],"version":manifest["version"],
            "source":h.hexdigest(),"total":ix,"heuristic":True,"full":dict(counters),
            "templates":len(templates),"maxTemplateShare":max(templates.values())/sum(templates.values()),
            "byDomain":dict(groups),"review":sample,
            "reviewDigest":sha256(json.dumps(sorted(ident for group in review.values() for ident,_ in group)).encode()).hexdigest(),
            "flags":sorted(ISSUES),"clean":not counters["anyIssue"]}


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("source",type=Path)
    p.add_argument("report",type=Path)
    args=p.parse_args()
    result=examine(args.source)
    with args.report.open("x",encoding="utf8") as output:
        json.dump(result,output,ensure_ascii=False,indent=2)
        output.write("\n")
    print(json.dumps({"version":result["version"], **result["full"], "sampleFlags":sum(s["anyIssue"] for s in result["review"].values())}))
    raise SystemExit(0 if result["clean"] else 1)
