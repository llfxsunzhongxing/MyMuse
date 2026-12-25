"""Add an explicit user-supplied reference to ambiguous synthetic probes.

These are assisted lookups, not substitutes for the original unassisted suite.
A dependency query discloses only the dependent's number, never the prerequisite.
No queries are dropped or relabelled.
"""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

NUMBER=re.compile(r"[A-Z]{2}-[0-9]{4}-[0-9]{5}")


def clarified(q):
    which=q["category"]
    question=q["query"]
    if which=="cross-scope-bait":
        # Ask about a precise, unavailable path in the synthetic dataset.
        # Its id alone can collide with a local record.
        key=q["mustExcludeVersions"][0]["key"]
        business=NUMBER.search(question)
        if not business:
            raise ValueError("Missing reference")
        return f"请查找「{key}」对应的记录，编号 {business[0]}。"
    if not q["answerable"] or which=="exact-id":
        return question
    business=next((s for s in q["acceptableAliases"] if NUMBER.fullmatch(s)),None)
    if business is None:
        raise ValueError("Missing number")
    if which=="long-tail":
        prefix=question.split("……")[0]
        return f"请查找「{prefix}」对应的原文，编号 {business}，末尾提到了什么？"
    if which=="dependency":
        return f"编号 {business}，{question}"
    if business in question:
        return question
    return f"{question} 我指的是编号 {business}。"


def main():
    p=argparse.ArgumentParser()
    p.add_argument("source", type=Path)
    args=p.parse_args()
    if not re.fullmatch(r"(?:scoped-)?queries-capacity-[0-9]+-s[0-9]+\.jsonl",args.source.name):
        raise ValueError("Expected the synthetic query list")
    raw=args.source.read_bytes()
    cases=[json.loads(s) for s in raw.splitlines()]
    if len(cases)!=1200 or len({r["id"] for r in cases})!=1200:
        raise ValueError("Expected 1200 unique ids")
    if any((r["owner"],r["agentId"]) != ("scale-user","default") for r in cases):
        raise ValueError("Repair the query list first")
    new=[{**q,"query":clarified(q)} for q in cases]
    # Small corpora can have fewer bait/dependency records than probes.
    # Count duplicates explicitly and prohibit inconsistent answers.
    unique={}
    for q in new:
        labels=sorted((v["key"],v["revision"]) for v in q["allowedVersions"])
        if unique.setdefault(q["query"],labels)!=labels:
            raise ValueError("Follow-up still maps to different answers")
    destination=args.source.with_name("followup-"+args.source.name)
    content=b"".join((json.dumps(q,ensure_ascii=False,separators=(",",":"))+"\n").encode() for q in new)
    with destination.open("xb") as f:
        f.write(content)
    print(json.dumps({"suite":"assisted","source":sha256(raw).hexdigest(),
                      "probes":sha256(content).hexdigest(),"queries":len(new),
                      "unique":len(unique),"repeats":len(new)-len(unique),
                      "changed":dict(Counter(q["category"] for q,r in zip(cases,new)
                                             if q["query"]!=r["query"]))}))


if __name__=="__main__":
    main()
