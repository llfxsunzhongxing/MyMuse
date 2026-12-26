"""Grade one isolated recheck-library run without exporting case IDs or text."""
import argparse
import json
from pathlib import Path

from audit_sealed import check, digest, read_set, validate
from score_actions import FOLLOWUP_RANK, REVISED_SEARCH
from score_capacity import BGE, digest as identity

RUNNER="c4daa926e8f57817d786f175696efe1c1195b446a0bb44ca473599c9d5910f64"


DRAIN_RUNNER="c81cc7b4314b7a2bdcd1a5053409f409d6e5ae895b6280971cf5c38cb5fb90ea"
PREFIX_SEARCH="06d8324f65754f513730b339fa6ef1bb440f2721cb6595e2de24981f3a4198a9"
PREFIX_LOOKUP="4a8e57eb2d373eaaaaf27053ac101b84b8a0bf2fd2e8b7d449622296c726ea80"


def fact_hash(fact):
    return digest((fact["key"]+"\n"+fact["value"]).encode("utf8"))


def recount(questions, labels, results):
    # Rebuild the authorized set globally. A candidate belonging to another
    # case is a legal distractor only if its own version is still current.
    current={}
    for q in questions.values():
        for f in q["history"]:
            current[f["key"]]=f
    active={fact_hash(f) for f in current.values() if f["status"]=="active"}
    check(len(results)==len(questions) and {r["id"] for r in results}==questions.keys()==labels.keys(),
          "Duplicate or missing cases")
    ranks=[]
    for item in results:
        k=item["id"]
        targets=[f for f in questions[k]["history"] if f["revision"]==labels[k]["revision"]]
        check(len(targets)==1 and fact_hash(targets[0]) in active, "Not a live target")
        wanted=fact_hash(targets[0])
        found=item["ranked"]
        check(isinstance(found,list) and len(found)==len(set(found))<=8 and set(found)<=active,
              "Duplicate, stale or unknown candidate")
        ranks.append(found.index(wanted)+1 if wanted in found else 0)
    return {"facts":len(active),"cases":len(ranks),"first":ranks.count(1),
            "hit":sum(bool(i) for i in ranks),"mrr":sum(1/i for i in ranks if i)/len(ranks),
            "staleOrUnknown":0}


def score(base, raw):
    valid=validate(base)
    manifest=json.loads((base/"manifest.json").read_bytes())
    inputs=read_set(base,"inputs","sealed",manifest)
    labels=read_set(base,"labels","sealed",manifest)
    data=raw.read_bytes()
    row=json.loads(data)
    check(row["kind"]=="known-retrieval" and row["version"]==valid["version"] and
          row["inputs"]==manifest["partitions"]["sealed"]["inputs"] and row["model"]==BGE,
          "Unexpected library or probes")
    source=row["source"]
    check(set(source)=={"suggest","lookup","runner","searchHash"} and
          source["suggest"]==FOLLOWUP_RANK,"Unknown retrieval implementation")
    measurement={}
    if source["runner"] == DRAIN_RUNNER:
        check(source["searchHash"]==PREFIX_SEARCH and source["lookup"]==PREFIX_LOOKUP,
              "Changed post-drain retrieval")
        check(type(row["tail"]) is int and 0 <= row["tail"] <= 1200 and
              type(row["processed"]) is int and 0 < row["processed"] <= 5000,
              "Invalid index preparation counts")
        measurement={"tail":row["tail"], "processed":row["processed"]}
    else:
        check(source["runner"]==RUNNER and source["searchHash"]==REVISED_SEARCH and
              "tail" not in row and "processed" not in row,"Unknown original runner")
    identity(source["lookup"])
    build=identity(row["build"],40)
    result=recount(inputs,labels,row["results"])
    check(row["cases"]==result["cases"]==300 and row["facts"]==result["facts"]==600 and
          row["revision"]==sum(len(q["history"]) for q in inputs.values())==1200,
          "Incomplete snapshot")
    return {**result,**measurement,"model":BGE,"kind":"known-retrieval","build":build,"version":row["version"],
            "source":source,"inputs":row["inputs"],"sha256":digest(data)}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base",type=Path)
    parser.add_argument("raw",type=Path)
    parser.add_argument("--out",type=Path,required=True)
    args=parser.parse_args()
    result=score(args.base,args.raw)
    with args.out.open("x",encoding="utf-8") as stream:
        json.dump(result,stream,indent=2,allow_nan=False)
        stream.write("\n")
    print(json.dumps({k:result[k] for k in ("version","first","hit","mrr")}))
