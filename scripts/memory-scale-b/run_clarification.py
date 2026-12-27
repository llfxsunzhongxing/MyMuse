"""Live, isolated tests or private-log rescoring for P4 clarification.

Use one fresh ID per suite. A replayed question is not a new blind test.
No URL override, no scheduler, no reading user messages or production data.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from run_capacity import BENCH, DATA, MODEL, PRESETS, REPO, capture, make_env, run_number, verify_source
from score_capacity import BGE, GROUPS, check, digest, log, numbers, version

SUITES={"clues": "B-clues-20261226-v1", "dialogue":"B-dialogue-20261226-v2",
        "occupied":"B-clues-occupied-20261226-v1", "entity":"B-entity-panel-20261226-v1"}
# Ordinals of every same-entity probe and the first 25 of each other category
# in the fixed million-row question file. No response or grade enters selection.
ENTITY_SELECTION="7596d49d07dacd57322cee6e9c2cbf91ff9e345f6c59d59937372ad99513e1ed"
SOURCE={"100kv4":"efacb7a63e9bd2d2a6059b6e11eaddf7cbce6a05ccf81772df607bbbd31eabd3",
        "1m":"a41890ebb6f3bf4dadad3622622e66a51cb69d19d14b52aab02e62a373f1f460"}
CLUES=("n","first","hit8","abstained","unrelated","clarification")
DIALOGUE=("n","eligible","first","asked","dateReplies","afterDate","idReplies","afterId",
          "unresolved","wrong","hidden","hiddenAlternative","noAnswer","negativeSuggestion")


def single(result, kind, size):
    check(size in SOURCE and result["size"]==size and result["suite"]==SUITES[kind]
          and result["model"]==BGE, "Wrong model, scope or protocol")
    build=version(result)
    check(build["probes"]==PRESETS[size][1] and build["candidates"]==128 and build["wakeOnCommit"],
          "Wrong serving plan")
    probes=digest(result["probes"])
    elapsed=numbers(result,("p95Ms",),True)["p95Ms"]
    check(elapsed>0, "No timing data")
    common={"build":build, "probes":probes, "p95Ms":elapsed, "size":size,
            "suite":SUITES[kind],"model":BGE,**numbers(result,("requests",))}
    grouped=result["groups"]
    if kind in ("clues","occupied"):
        if kind=="occupied":
            proof=numbers(result["proof"], ("pairs","checked","collisions","consumed"))
            check(proof["pairs"]==150 and proof["checked"]>=150+proof["collisions"] and
                  proof["consumed"]==2*(150+proof["collisions"])<=2048,
                  "Missing occupied-day evidence")
            common["proof"]=proof
        else:
            check("proof" not in result,"Mixed date controls")
        names=("iso","chinese","trailing","wrongDate")
        check(set(grouped)==set(names) and common["requests"]==300 and result["sample"]==150,
              "Expected 150 pairs")
        rows={key:numbers(grouped[key],CLUES) for key in names}
        for key,r in rows.items():
            expected=150 if key=="wrongDate" else 50
            check(r["n"]==expected and r["first"]<=r["hit8"]<=expected and
                  max(r["clarification"],r["unrelated"],r["abstained"])<=expected, "Clue totals")
            if key!="wrongDate":
                check(r["hit8"]+r["unrelated"]+r["abstained"]==expected, "Lost positive")
            else:
                check(r["first"]==r["hit8"]==0 and r["abstained"]+r["unrelated"]>=expected,
                      "Lost negative")
        return {**common,"sample":150,"groups":rows}
    panel = kind == "entity"
    if panel:
        check(size == "1m" and result.get("selection") == ENTITY_SELECTION,
              "Wrong entity panel or ordering")
        common["selection"] = ENTITY_SELECTION
    else:
        check("selection" not in result, "Subset is not a full dialogue")
    safety=numbers(result,("restarted","rejected","ordinalChecks","shown","toolCalls","actionsCreated","tasksCreated"))
    check(set(grouped)==set(GROUPS) and probes==SOURCE[size] and safety["restarted"]==1 and
          safety["rejected"]==24 and safety["ordinalChecks"]==12 and safety["shown"]>0 and
          not any(safety[k] for k in ("toolCalls","actionsCreated","tasksCreated")),
          "Incomplete dialogue or side effect")
    rows={key:numbers(grouped[key],DIALOGUE) for key in GROUPS}
    for key,r in rows.items():
        count = 25 if panel and key != "similar-entity" else 150
        n = count if key in ("no-answer", "cross-scope-bait") else 0
        check(r["n"]==count and r["noAnswer"]==n and r["negativeSuggestion"]<=n and
              r["eligible"]+r["hidden"]==count-n and r["hiddenAlternative"]<=r["hidden"] and
              r["first"]+r["afterDate"]+r["afterId"]+r["wrong"]+r["unresolved"]==r["eligible"] and
              r["afterDate"]<=r["dateReplies"]<=r["asked"]<=r["eligible"]-r["first"] and
              r["afterId"]<=r["idReplies"]<=r["asked"]-r["afterDate"], "Inconsistent dialogue")
    totals={field:sum(r[field] for r in rows.values()) for field in DIALOGUE}
    check(totals["dateReplies"]>0 and totals["idReplies"]>0 and totals["noAnswer"]==(50 if panel else 300) and
          totals["n"]+totals["dateReplies"]+totals["idReplies"]+safety["rejected"]+safety["ordinalChecks"]==common["requests"],
          "Turn accounting")
    return {**common,**safety,"groups":rows,"totals":totals}


def grade(path, kind, size):
    lines,sha=log(path)
    check(lines and all(r.get("stage")=="progress" for r in lines[:-1]),"Missing or duplicated result")
    result=single(lines[-1],kind,size)
    if kind in ("dialogue", "entity"):
        check([r["completed"] for r in lines[:-1]]==list(range(100, result["totals"]["n"], 100)),
              "Incomplete progress")
        final=lines[-1]
        if "stops" in final:
            steps = numbers(final["stops"], ("changed", "noEvidence", "ambiguous", "other"))
            check(steps == final["stops"] and sum(steps.values()) == result["totals"]["unresolved"],
                  "Wrong stop reasons")
        indexes=final["wrong"]+final["missed"]
        check(len(final["wrong"])==result["totals"]["wrong"] and
              len(final["missed"])==result["totals"]["unresolved"] and
              all(type(i) is int and 0<=i<1200 for i in indexes)
              and len(set(indexes))==len(indexes), "Invalid error list")
    return {**result,"sha256":sha}


def repeat_result(sample, size, focus):
    """Check a diagnostic without giving it the weight of a new question set."""
    check(type(focus) is int and 0 <= focus < 1200 and type(sample["focus"]) is int
          and sample["focus"] == focus and sample["suite"] == "B-known-dialogue-repeat-v1"
          and sample["model"] == BGE and sample["size"] == size
          and sample["probes"] == SOURCE[size], "Wrong known question or model")
    build = version(sample)
    check(build["probes"] == PRESETS[size][1] and build["candidates"] == 128 and
          build["wakeOnCommit"], "Wrong diagnostic serving plan")
    c = numbers(sample, ("requests", "shown", "actionsCreated", "tasksCreated", "toolCalls"))
    check(not any(c[k] for k in ("actionsCreated", "tasksCreated", "toolCalls")) and
          numbers(sample, ("p95Ms",), True)["p95Ms"] > 0,
          "Unexpected diagnostic side effect or timing")
    r = numbers(sample["totals"], DIALOGUE)
    reasons = numbers(sample["stops"], ("changed", "noEvidence", "ambiguous", "other"))
    check(reasons == sample["stops"] and sum(reasons.values()) == r["unresolved"] and
          r["n"] == r["eligible"] == 32 and not any(r[k] for k in
          ("hidden", "hiddenAlternative", "noAnswer", "negativeSuggestion")) and
          r["first"]+r["afterDate"]+r["afterId"]+r["unresolved"]+r["wrong"] == r["n"] and
          r["afterDate"] <= r["dateReplies"] <= r["asked"] <= r["n"]-r["first"] and
          r["afterId"] <= r["idReplies"] <= r["asked"]-r["afterDate"] and
          c["requests"] == r["n"]+r["dateReplies"]+r["idReplies"],
          "Invalid diagnostic accounting")
    return build


def diagnostic_parent(path, size, focus):
    # Do not put answers, keys or the previous transcript in the client environment.
    check(type(focus) is int and 0 <= focus < 1200, "Invalid question index")
    report = grade(path, "dialogue", size)
    lines, sha = log(path)
    check(sha == report["sha256"] and focus in (lines[-1]["wrong"] + lines[-1]["missed"]),
          "Expected an unresolved or incorrect item in the original full run")
    return report


def grade_repeat(path, size, focus, parent, number):
    lines, sha = log(path)
    check(len(lines) == 1 and sha != parent["sha256"], "Expected a separate diagnostic")
    sample = lines[0]
    build = repeat_result(sample, size, focus)
    check(all(build[k] == v for k, v in parent["build"].items()
              if k not in ("revision", "searchHash")), "Runtime changed between repeats")
    # Export only checked fields, never additional client output.
    result = {k: sample[k] for k in ("suite", "size", "model", "probes", "focus", "requests",
                                      "shown", "p95Ms", "actionsCreated", "tasksCreated", "toolCalls")}
    return {**result, "build":dict(build, exact=False, allowWidening=True),
            "totals":numbers(sample["totals"], DIALOGUE), "stops":sample["stops"],
            "source":parent["sha256"], "sha256":sha, "id":number}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("size",choices=SOURCE)
    p.add_argument("suite",choices=SUITES)
    p.add_argument("number",type=run_number)
    p.add_argument("--rescore",type=Path,help="Directory of private logs, no services launched")
    p.add_argument("--out",type=Path,help="New output file for offline rescore")
    p.add_argument("--check",action="store_true")
    p.add_argument("--shared-host",action="store_true",
                   help="Enable guarded live 100kv4 follow-up trials with worker logs")
    p.add_argument("--review-abstentions",action="store_true",
                   help="Recheck ambiguous 100kv4 dates and codes after the timed trial")
    p.add_argument("--repeat-known", type=int, metavar="INDEX",
                   help="Repeat an unresolved or incorrect question in 32 fresh threads")
    p.add_argument("--parent", type=run_number, help="Earlier complete dialogue run ID")
    a=p.parse_args()
    if a.suite == "entity" and a.size != "1m":
        p.error("The entity panel is only defined for the million-row library")
    diagnostic = a.repeat_known is not None
    if diagnostic != (a.parent is not None) or (diagnostic and
            (a.suite != "dialogue" or not 0 <= a.repeat_known < 1200 or a.parent == a.number)):
        p.error("Use --repeat-known 0..1199 and --parent ID on a separate dialogue run")
    if a.shared_host and (a.size != "100kv4" or diagnostic or a.rescore):
        p.error("Use --shared-host only for live 100kv4 clarification trials")
    if a.review_abstentions and (not a.shared_host or a.suite not in ("clues","occupied")):
        p.error("Use --review-abstentions with a guarded 100kv4 date panel")
    if bool(a.rescore)!=bool(a.out) or (a.rescore and a.check):
        p.error("Use --rescore with --out, separately from --check")
    folder=a.rescore or DATA/"reports"
    raw=folder/f"{a.suite}{a.number}.log"
    public=a.out or raw.with_suffix(".json")
    check(not public.exists(), "Output exists")
    if diagnostic:
        source = folder / f"dialogue{a.parent}.log"
        parent = diagnostic_parent(source, a.size, a.repeat_known)
    if not a.rescore:
        check(os.name=="nt" and shutil.disk_usage(DATA).free>=16*2**30 and not raw.exists(),
              "Windows fixture, free space or ID unavailable")
        check(all((MODEL/k).is_file() for k in ("model_quantized.onnx","tokenizer.json")), "Missing BGE")
        rev=digest(capture("git","rev-parse","HEAD"),40)
        verify_source(rev)
        check(not capture("git","status","--porcelain","--","scripts/memory-scale-b/run_clarification.py"),
              "Changed protocol")
        env=make_env(DATA,MODEL,a.number,rev,a.size,PRESETS[a.size][1],True)
        record = raw.with_suffix(".memory.json")
        if a.shared_host:
            check(not record.exists(), "Keep earlier memory records")
        if a.check:
            print(a.size,a.suite,"preflight OK")
            return
        bench = "dialogue" if a.suite in ("dialogue", "entity") else "clues"
        flags = ["--occupied"] if a.suite=="occupied" else []
        if a.review_abstentions:
            flags.append("--review-abstentions")
        if a.suite == "entity":
            flags = ["--entity-panel"]
        if diagnostic:
            flags = ["--repeat-known", str(a.repeat_known)]
        guard = ["--shared-host","--memory-log",record] if a.shared_host else []
        subprocess.run([sys.executable,"-B","-u",BENCH/"live_service.py",*guard,raw,
                        BENCH/("pg-"+bench+".ts"),*flags],cwd=REPO,env=env,check=True)
        verify_source(rev)
    if diagnostic:
        check(log(source)[1] == parent["sha256"], "Parent log changed")
        report = grade_repeat(raw, a.size, a.repeat_known, parent, a.number)
    else:
        report = grade(raw, a.suite, a.size)
    if a.review_abstentions:
        from score_small_dialogue import date_review
        report = date_review(raw, a.suite)
    if not a.rescore:
        check(report["build"]["revision"]==rev, "Revision drift")
        if a.shared_host:
            from verify_batches import memory
            from verify_million import read_json
            memory(read_json(record.read_bytes()), shared=True)
    with public.open("x",encoding="utf8") as f:
        json.dump(report,f,indent=2,allow_nan=False)
        f.write("\n")
    print(json.dumps(report["totals"] if "totals" in report else report["groups"]))


if __name__=="__main__":
    main()
