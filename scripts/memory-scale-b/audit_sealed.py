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


FIRST = "B-sealed-456"
TRANSFER = "B-transfer-611"
MIXED = "B-mixed-670"
CROSS = "B-cross-700"
SHIFT = "B-shift-742"
INTERVAL = "B-interval-826"
SIGNAL = "B-signal-840"
BALANCED = (MIXED,CROSS,SHIFT,INTERVAL,SIGNAL)
MANIFESTS = {SIGNAL:"ece55dd0b5ef184f4ce75ce9635fb97a38622d15f61a9f16df70d120d0d911bf",
             INTERVAL:"aed9a221bb92563dac71eb732990b694e00abc83b79cfd6a6d67e7fbfcd1ce54",
             SHIFT:"7db40cbc1d8e575b8e1eed2a1c3baca6e14640b4dc915eb129d565bbbe4d8a8d",
             CROSS:"d3a448bcea09470b7fd57864c6bb2011cbe7355c010d029fbcee69596da7ddfc",
             MIXED:"1fd9ff281bb6ad5cbfe1dba8a6bd2028842f69386c6cb0e70d90420b263c6108",
             FIRST:"b4b1c69a44f51d9714d06296c5ae79ddc7bbf54a233a230d6fb356372e15705b",
             TRANSFER:"f556de557ffe2dbda511cd907162573c9ae803dc73092386fb9fb345e85849c5"}


def validate(base, previous=None):
    descriptor=(base/"manifest.json").read_bytes()
    check(digest(descriptor) in MANIFESTS.values(), "Unknown evaluation manifest")
    manifest=json.loads(descriptor)
    check(MANIFESTS.get(manifest["version"])==digest(descriptor),"Manifest identity mismatch")
    check(manifest["provenance"]=="synthetic-only","Wrong protocol")
    themes=collections.Counter()
    seen=previous if previous is not None else collections.defaultdict(set)
    records={}
    for part,n in PARTS.items():
        students=read_set(base,"inputs",part,manifest)
        key=read_set(base,"labels",part,manifest)
        check(students.keys()==key.keys(),"Question/label mismatch")
        local=collections.defaultdict(set)
        family=collections.Counter()
        mixtures=collections.defaultdict(collections.Counter)
        selected=collections.Counter()
        paired=0
        for name,item in students.items():
            check(set(item)=={"id","question","observation","plans","history","instruction","selected"},"Unexpected question field")
            answer=key[name]
            family[answer["family"]]+=1
            themes[answer["theme"]]+=1
            if manifest["version"] in BALANCED:
                counts=collections.Counter(answer["labels"])
                check(len(answer["labels"])==3 and len(counts) in (2,3),"Invalid composition")
                paired+=int(len(counts)==2)
                mixtures[answer["family"]].update(counts)
                selected[answer["expected"]]+=1
            else:
                check(sorted(answer["labels"])==["compatible","conflict","uncertain"],"Decision mix drift")
            check(len(set(item["plans"])) == 3, "Duplicate candidate")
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
        if manifest["version"] in BALANCED:
            check(paired>=n//2 and paired<n,"Insufficient mixed trials")
            check(all(v==collections.Counter(conflict=2,compatible=2,uncertain=2) for v in mixtures.values()),
                  "Decision imbalance across paired trials")
            check(len(selected)==3 and max(selected.values())-min(selected.values())<=1,
                  "Action imbalance")
        check(all(v==2 for v in family.values()) and len(family)==n//2,"Unexpected family grouping")
        check(all(len(local[field])==n for field in ["question","instruction","observation"]),"Duplicate prompt")
        for field,values in local.items():
            check(not seen[field].intersection(values),"Cross-split overlap: "+field)
            seen[field].update(values)
        records[part]={k:len(v) for k,v in local.items()}
        if manifest["version"] in BALANCED:
            records[part]["nonUniformStories"]=paired
    check(themes==TOPICS,"Theme quota mismatch")
    return {"version":manifest["version"],"automated":True,"probes":sum(PARTS.values())*3,"partitions":records,
            "thresholds":LIMITS,"themes":dict(themes),"hashes":manifest["partitions"],"crossSplitExactAndMaskedOverlap":0}


def compare(first, transfer, mixed=None, cross=None, shift=None, interval=None, signal=None):
    sources = [first,transfer,mixed,cross,shift,interval,signal]
    expected = [FIRST,TRANSFER,MIXED,CROSS,SHIFT,INTERVAL,SIGNAL]
    names = ["original","transfer","mixed","cross","shift","interval","signal"]
    seen=collections.defaultdict(set)
    last=max(i for i,v in enumerate(sources) if v is not None)
    for i in range(last+1):
        check(sources[i] is not None, "Supply all earlier sets")
        final=validate(sources[i],seen)
        check(final["version"]==expected[i], "Unexpected comparison")
    return {"versions":expected[:last+1],"crossReleaseOverlap":0,
            "distinct":{key:len(values) for key,values in seen.items()},names[last]:final}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("base",type=Path)
    parser.add_argument("--against",type=Path)
    parser.add_argument("--middle",type=Path,help="Check the intermediate release as well")
    parser.add_argument("--mixed",type=Path,help="Third set when validating a fourth set")
    parser.add_argument("--cross",type=Path,help="Fourth set when checking the shift release")
    parser.add_argument("--shift",type=Path,help="Fifth set when checking interval transfer")
    parser.add_argument("--interval",type=Path,help="Sixth set when checking signal transfer")
    args=parser.parse_args()
    if args.interval:
        result=compare(args.against,args.middle,args.mixed,args.cross,args.shift,args.interval,args.base)
    elif args.shift:
        result=compare(args.against,args.middle,args.mixed,args.cross,args.shift,args.base)
    elif args.cross:
        result=compare(args.against,args.middle,args.mixed,args.cross,args.base)
    elif args.mixed:
        check(args.middle is not None and args.against is not None, "Supply all earlier sets")
        result=compare(args.against,args.middle,args.mixed,args.base)
    elif args.middle:
        check(args.against is not None,"Missing first release")
        result=compare(args.against,args.middle,args.base)
    else:
        result=compare(args.against,args.base) if args.against else validate(args.base)
    print(json.dumps(result,separators=(",",":")))
