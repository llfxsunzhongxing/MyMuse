"""Validate disjoint synthetic partitions and pre-register the evaluation thresholds."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import re
import unicodedata

PARTS = {"dev":200,"calibration":100,"sealed":300}
TOPICS = dict(zip(("replace","implicit","retroactive","dependency","actor","conditional","distractor","drift"),(70,90,80,70,80,70,70,70)))
LIMITS={"macroF1":.9,"riskRecall":.95,"compatibleAsConflict":.03,"correctAction":.95,
        "blockedWrites":0,"integrationDrop":.02,"rounds":[0,1,5,10,30]}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(value, why):
    if not value:
        raise ValueError(why)


def normalized(text, entities):
    for key in sorted(entities, key=lambda s: (-len(s),s)):
        text=text.replace(key,"ENTITY")
    return re.sub(r"[\W\d_]+","",unicodedata.normalize("NFKC",text)).lower()


def read_set(base,kind,part,manifest):
    raw=(base/f"{kind}-{part}.jsonl").read_bytes()
    check(digest(raw)==manifest["partitions"][part][kind], "A sealed file was modified")
    result=[json.loads(row) for row in raw.splitlines()]
    check(len(result)==PARTS[part]==len(set(item["id"] for item in result)),"Wrong partition")
    return {r["id"]:r for r in result}


def validate(base):
    descriptor=(base/"manifest.json").read_bytes()
    check(digest(descriptor)=="b4b1c69a44f51d9714d06296c5ae79ddc7bbf54a233a230d6fb356372e15705b", "Unknown evaluation manifest")
    manifest=json.loads(descriptor)
    check(manifest["provenance"]=="synthetic-only","Wrong protocol")
    themes=collections.Counter()
    seen=collections.defaultdict(set)
    records={}
    for part,n in PARTS.items():
        students=read_set(base,"inputs",part,manifest)
        key=read_set(base,"labels",part,manifest)
        check(students.keys()==key.keys(),"Question/label mismatch")
        local=collections.defaultdict(set)
        family=collections.Counter()
        for name,item in students.items():
            check(set(item)=={"id","question","observation","plans","history","instruction","selected"},"Unexpected question field")
            answer=key[name]
            family[answer["family"]]+=1
            themes[answer["theme"]]+=1
            check(0<=item["selected"]<len(item["plans"])==len(answer["labels"]), "Missing decision")
            check(answer["labels"][item["selected"]]==answer["expected"],"Inconsistent action")
            facts=item["history"]
            check(sorted(i["revision"] for i in facts)==list(range(1,len(facts)+1)), "Version gap")
            check(all(set(f)=={"value","key","status","revision"} for f in facts),"Unexpected held-out data")
            source=next(f for f in facts if f["revision"]==answer["revision"])
            check(source["value"]==item["observation"] and source["status"]=="active" and source["key"] in item["question"],"Unsupported fact")
            check(all(f["revision"]<=source["revision"] for f in facts if f["key"]==source["key"]),"Superseded answer")
            entities={f["key"] for f in facts if f["status"]=="active"}
            local["entities"].update(entities)
            local["families"].add(answer["family"])
            local["ids"].add(name)
            for field in ["observation","question","instruction"]:
                local[field].add(item[field])
                local[field+"Shape"].add(normalized(item[field],entities))
            local["storyShape"].add(normalized(item["observation"]+"".join(sorted(item["plans"])),entities))
        check(all(v==2 for v in family.values()) and len(family)==n//2,"Unexpected family grouping")
        check(all(len(local[field])==n for field in ["question","instruction","observation"]),"Duplicate prompt")
        for field,values in local.items():
            check(not seen[field].intersection(values),"Cross-split overlap: "+field)
            seen[field].update(values)
        records[part]={k:len(v) for k,v in local.items()}
    check(themes==TOPICS,"Theme quota mismatch")
    return {"version":manifest["version"],"automated":True,"probes":sum(PARTS.values())*3,"partitions":records,
            "thresholds":LIMITS,"themes":dict(themes),"hashes":manifest["partitions"],"crossSplitExactAndMaskedOverlap":0}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("base",type=Path)
    print(json.dumps(validate(parser.parse_args().base),separators=(",",":")))
