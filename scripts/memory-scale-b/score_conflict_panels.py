"""Regrade frozen provider logs offline. Emit aggregate counts only."""
import argparse
from collections import Counter
import json
from pathlib import Path

from prepare_stale import DATASET, RELEASE, require
from score_cues import PINS, author, validate_sets
from score_sealed import CLASSES, OUTPUTS, PERSONAL_JUDGE, grade as grade_stories
from score_stale import DECISIONS, PANELS, grade as grade_pairs

HISTORY = [f"dev{i}" for i in range(1, 11)] + ["val1", "val2", "blind1"]
KNOWN = ("signal840", "interval826")


def check_pair(stats, expected):
    changed, decoy = stats["changed"], stats["decoy"]
    require(all(set(values) == set(DECISIONS)
                and all(type(x) is int and x >= 0 for x in values.values())
                for values in (changed, decoy)), "Invalid response counts")
    require(expected == stats["n"] == sum(changed.values()) == sum(decoy.values())
            and stats["flagged"] == changed["conflict"] + changed["uncertain"]
            and changed["unavailable"] == decoy["unavailable"]
            and stats["flagged"] + decoy["compatible"] - expected <= stats["paired"]
            <= min(stats["flagged"], decoy["compatible"])
            and 0 <= stats["pairedFamilies"] <= min(stats["paired"], stats["families"]),
            "Invalid pairing or count")


def totals(report):
    require(report["kind"] == "paired-memory-evidence-v1" and report["source"] == DATASET
            and report["release"] == RELEASE and set(report["external"]) == set(HISTORY),
            "Incomplete development or holdout history")
    raw = set()
    calls = Counter()
    usage = Counter()
    for name in HISTORY:
        run = report["external"][name]
        panel = ("development" if name.startswith("dev") else
                 "validation" if name.startswith("val") else "holdout")
        n = 200 if panel == "holdout" else 100
        require(run["panel"] == panel and run["logSha256"] not in raw
                and (run["labels"], run["inputs"]) == (PANELS[panel]["labels"], PANELS[panel]["inputs"]),
                "Panel substitution")
        raw.add(run["logSha256"])
        check_pair(run["total"], n)
        for part in ("T1", "T2"):
            check_pair(run["byType"][part], n//2)
        for field in ("changed", "decoy"):
            summed = sum((Counter(p[field]) for p in run["byType"].values()), Counter())
            require(summed == Counter(run["total"][field]), "Inconsistent strata")
        require(sum(p["paired"] for p in run["byType"].values()) == run["total"]["paired"],
                "Paired outcome mismatch")
        calls["publicPairs"] += run["diagnostics"]["calls"]
        usage.update(run["diagnostics"]["usage"])
    require(report["external"]["blind1"]["judge"] == PERSONAL_JUDGE, "Different holdout judge")
    names = {f"rg{n}-{family}" for n in (1, 2) for family in KNOWN}
    require(set(report["regressions"]) == names, "Missing prior regressions")
    for name, r in report["regressions"].items():
        require(r["records"] == 300 and r["rows"] == list(CLASSES) and r["columns"] == list(OUTPUTS)
                and len(r["matrix"]) == 3
                and all(len(row) == 4 and sum(row) == 300 for row in r["matrix"])
                and r["response"] not in raw
                and (not name.startswith("rg2-") or r["judge"] == PERSONAL_JUDGE),
                "Wrong known story count or judge")
        raw.add(r["response"])
        calls["openedStories"] += r["billing"]["requests"]
        usage.update(r["billing"]["tokens"])
    for part in ("development", "holdout"):
        entries = report["questionAuthoring"][part]
        require([r["questions"] for r in entries] == list(PINS[part]["issues"]),
                "Different authoring panels")
        for r in entries:
            calls["cueGeneration"] += r["calls"]
            bill = r["bill"]
            usage.update(prompt=bill["input"], cache=bill["cache"], generation=bill["output"])
    return {"calls":dict(calls), "tokens":dict(usage)}


def verify(report):
    require(report["logged"] == totals(report), "Provider totals do not match logs")


def collect(private, known):
    target = dict(kind="paired-memory-evidence-v1", source=DATASET, release=RELEASE,
                  external={}, regressions={}, questionAuthoring={})
    for tag in HISTORY:
        row = grade_pairs(private/"stale-v1"/f"results-{tag}.jsonl")
        target["external"][tag] = row
    for phase in ("rg1", "rg2"):
        for family in KNOWN:
            tag = f"{phase}-{family}"
            j = grade_stories(known/family, "sealed", [private/f"{tag}.jsonl"], regression=True)
            ans, d = j["responses"][0], j["decisions"]
            target["regressions"][tag] = dict(
                version=j["version"], records=j["records"], families=j["families"],
                response=ans["sha256"], judge=ans["judge"],
                billing={k:j["billing"][k] for k in ("requests", "retries", "tokens")},
                rows=list(j["rows"]), columns=list(j["columns"]),
                **{k:d[k] for k in ("matrix", "riskCount", "missedRisk", "pass")})
    validate_sets(private/"cues-v1")
    for part in ("development", "holdout"):
        _, rows = author(private/"cues-v1", part)
        target["questionAuthoring"][part] = rows
    target["logged"] = totals(target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--private", type=Path)
    parser.add_argument("--known", type=Path)
    args = parser.parse_args()
    if bool(args.private) != bool(args.known):
        parser.error("Use --private and --known together to regrade the source logs")
    if args.private:
        record = collect(args.private, args.known)
        if args.report.exists():
            require(json.loads(args.report.read_bytes()) == record, "Different source grades")
        else:
            with args.report.open("x", encoding="utf-8") as out:
                json.dump(record, out, ensure_ascii=False, indent=2, allow_nan=False)
                out.write("\n")
    else:
        record = json.loads(args.report.read_bytes())
        verify(record)
    print(json.dumps(record["external"]["blind1"]["total"]))
