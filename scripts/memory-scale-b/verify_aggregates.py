"""Audit the public aggregates offline. Raw queries, credentials and a live DB are not required.

A successful exit verifies arithmetic and provenance links. It is NOT a release pass.
The raw logs must be retained separately to independently authenticate measurements.
"""
import argparse
import json
from math import isclose
from pathlib import Path

from audit_sealed import LIMITS as ACTION_LIMITS
from score_capacity import BGE, COUNTS, GROUPS, LIMITS, SIZES, check, digest, measures, timings
from score_matrix import CATEGORIES, LEVELS, SCENARIOS
from score_sealed import matrix_values


def read(folder, name):
    obj = json.loads((folder / name).read_bytes())
    check(obj["format"] == "mymuse.aggregate.v1", "Wrong format")
    return obj


def http_gates(http):
    for key, count in (("concurrency1", 144), ("concurrency8", 144),
                       ("accepted", 25), ("visible", 25)):
        check(timings(http[key])["n"] == count, "Timing denominator")
    gates = {"noHttpFaults": not any(http[k] for k in
             ("errors", "degraded", "crossScope", "outstanding", "stale"))}
    limits = LIMITS.get(http["facts"])
    if limits:
        recall, loss, single, multi, visible = limits
        gates.update(singleP95=http["concurrency1"]["p95"] <= single,
                     concurrentP95=http["concurrency8"]["p95"] <= multi,
                     visibleP95=http["visible"]["p95"] <= visible)
    return gates


def quality_gates(sample, side, limits):
    gates = {}
    if limits:
        recall, loss = limits[:2]
    groups, total = sample["groups"], sample["overall"]
    check(set(groups) == set(GROUPS) and all(
        g["n"] == 150 and g["answerable"] == (0 if k in GROUPS[-2:] else 150)
        for k, g in groups.items()), "Group sizes")
    check(sample["evidence"]["labels"] == total["n"] and
          sample["evidence"]["complete"] == total["completeEvidence"], "Evidence denominator")
    for row in [total, *groups.values()]:
        check((row["mrr"] is None) == (row["answerable"] == 0), "Undefined MRR")
        # Reconstruct the raw reciprocal-rank sum used by the scorer.
        # (51 / 150) * 150 can otherwise be one ulp above 51.
        rr = (row["mrr"] or 0) * row["answerable"]
        if isclose(rr, round(rr), rel_tol=0, abs_tol=1e-12):
            rr = round(rr)
        measures({**row, "mrr": rr})
    check(all(total[k] == sum(g[k] for g in groups.values()) for k in COUNTS),
          "Grouped counts differ from total")
    check(isclose(total["mrr"] * total["answerable"],
                  sum((g["mrr"] or 0) * g["answerable"] for g in groups.values())), "MRR")
    check(isclose(sample["recall10"], total["common"] / total["denominator"]) and
          isclose(sample["hit8Loss"], (total["exact"] - total["hit"]) / total["answerable"]),
          "Wrong recall or hybrid loss")
    gates[side + "Safe"] = total["forbidden"] == 0 and not any(
        sample["evidence"][k] for k in ("wrongDay", "missingOrStale"))
    if limits:
        gates[side + "Recall"] = total["common"] * 100 >= recall * total["denominator"]
        gates[side + "HitLoss"] = (total["exact"] - total["hit"]) * 100 <= loss * total["answerable"]
    return gates


def capacity_trials(data):
    """Check every individual trip before testing release-specific coverage."""
    seen = set()
    quality = {}
    for run in data["trials"]:
        size, http = run["size"], run["http"]
        check(size in SIZES and run["bge"] == BGE, "Model or scale")
        check(run["httpRun"] not in seen, "Duplicate HTTP run")
        seen.add(run["httpRun"])
        source = data["datasets"][size]
        check(source["source"]["model"] == BGE and
              http["facts"] == source["bulkLoad"]["authorized"] == SIZES[size] and
              0 < http["chunks"] <= source["bulkLoad"]["chunks"], "Scope counts")
        digest(run["build"]["revision"], 40)
        digest(run["build"]["searchHash"])
        check(len(run["sourceDigests"]) == 3, "Missing log digest")
        for value in run["sourceDigests"]:
            digest(value)
        q1, q2 = run["qualityRuns"]
        check(q2 == q1 + 1, "Unexpected pair")
        # HTTP-only repeats must still cite the same measurements and build.
        lineage = (size, run["build"], run["sourceDigests"][:2], run["plain"], run["assisted"])
        check(quality.setdefault(q1, lineage) == lineage, "Reused quality run changed")
        check(run["plain"]["queryHash"] != run["assisted"]["queryHash"], "Repeated question list")
        gates = http_gates(http)
        limits = LIMITS.get(http["facts"])
        for side in ("plain", "assisted"):
            gates.update(quality_gates(run[side], side, limits))
        check(run["gates"] == gates and run["passed"] is all(gates.values()) and
              run["performanceTarget"] is bool(limits), "Incorrect capacity verdict")


def capacity(data):
    capacity_trials(data)
    check({run["size"] for run in data["trials"]} == set(SIZES), "Missing capacity")
    check(set(data["dependencyAudit"]) == set(SIZES), "Dependency scales")
    for size, pair in data["dependencyAudit"].items():
        check(pair["plain"]["versions"] == pair["assisted"]["versions"], "Dependency versions")
        for name in ("plain", "assisted"):
            side = pair[name]
            buckets = side["distribution"]
            n = any_hit = complete = contexts = 0
            for b in buckets:
                count, top, m = (b[k] for k in ("queries", "topOccurrences", "contexts"))
                check(all(type(v) is int and v > 0 for v in (count, top, m)) and
                      min(8, 2 * count) <= top <= 2 * count, "Dependency distribution")
                n += count * m
                contexts += m
                any_hit += min(count, top) * m
                complete += min(count, top // 2) * m
            check(150 == n == side["queries"] and contexts == side["contexts"] and
                  2 <= side["versions"] <= 2 * n and any_hit == side["hitUpperBound"] and
                  complete == side["completeUpperBound"], "Dependency bound")
            for trial in data["trials"]:
                if trial["size"] == size:
                    check(side["queryHash"] == trial[name]["queryHash"], "Dependency input")
    stages = data["generationSteps"]
    check([(s["operation"], s["active"]) for s in stages] ==
          [("build", 1), ("build", 1), ("publish", 2), ("build", 2),
           ("publish", 1), ("retire", 1)], "Wrong generation switch")
    for i, step in enumerate(stages):
        digest(step["sha256"])
        expected = [("1", 10000, 14123)]
        if i < 5:
            expected.append(("2", 768, 1101) if i == 0 else ("2", 10000, 14123))
        check([(r["generation"], r["facts"], r["chunks"]) for r in step["counts"]] == expected,
              "Partial generation")
    fan = data["fanout494"]
    digest(fan["sha256"])
    check(fan["processed"] == 5000 and fan["reconciled"] and
          fan["final"] == {"visible": 1, "pending": 0, "other": 1}, "Incomplete cascade")
    for pair in data["replicas"]:
        a, b = pair["clients"]
        check(a["build"] == b["build"] and a["queryHash"] == b["queryHash"] and
              0 <= pair["skewMs"] == abs(a["boot"] - b["boot"]) < 1000 and
              a["requests"] + b["requests"] == pair["requests"] == 594 and
              all(len(c["counters"]) == 6 and not any(c["counters"].values()) for c in (a, b)),
              "Incomplete paired test")


def stability(data):
    for run in data["windows"]:
        check(run["configuredSeconds"] == run["targetSeconds"], "Unexpected window duration")
        s = run["summary"]
        check(run["requests"] == sum(s["counters"].values()) == s["httpMs"]["n"] and
              run["writes"] == s["visibleMs"]["n"], "Window denominator")
        check(run["passed"] is all(run["gates"].values()), "Window verdict")
        if run["passed"]:
            check(run["effectiveSeconds"] >= run["targetSeconds"] and run["offlineMs"] == 0 and
                  run["unexpected"] / run["requests"] < .001 and
                  s["trend"]["ratio"] <= 1.2 and not any(s["reconciliation"].values()),
                  "Window is not continuous and reconciled")
    for run in data["matrix"]:
        cells, cfg = run["cells"], run["config"]
        check(run["kind"] in ("matrix", "smoke", "paced", "paced-smoke"), "Unknown load plan")
        smoke = run["kind"].endswith("smoke")
        paced = run["kind"].startswith("paced")
        names = ("dailyMixed", "hotspot") if paced else SCENARIOS
        levels = (8,) if paced else LEVELS
        check(run["verified"] and run["ann"] == "mock" and run["smoke"] is smoke and
              run["pass"] is not smoke and (cfg["rateLimit"] > 0) == paced and
              (smoke or (cfg["warmupMs"] >= 120000 and 300000 <= cfg["perLevelMs"] <= 600000)),
              "Short run cannot stand in for an acceptance run")
        check([(c["scenario"], c["concurrency"]) for c in cells] ==
              [(s, level) for s in names for level in levels], "Missing workload")
        for cell in cells:
            check(cell["durationMs"] == cfg["perLevelMs"] and
                  cell["requests"] == cell["reads"] + cell["writes"] == sum(cell["statuses"].values()),
                  "Wrong cell duration or denominator")
            flags = cell["assertions"]
            check(all(flags[k] == 0 for k in ("leaks", "staleAdopted", "lostUpdates", "scopedMismatch"))
                  and cell["backlog"]["end"] == 0 and cell["consumerErrors"] == 0, "Unsafe cell")
            if cell["scenario"] == "multiTenant":
                check(cell["execution"] == dict(dispatches=4, scopeChangesRejected=4,
                                                retries=4, duplicates=0)
                      and flags["duplicateExternalWrites"] == 0, "Missing dispatch ledger")
            else:
                check(cell["execution"] is None and flags["duplicateExternalWrites"] is None,
                      "Unmeasured dispatch metric")
            if paced:
                check(cell["requests"] * 1000 == cfg["rateLimit"] * cfg["perLevelMs"] and
                      cell["plannedToFinish"]["count"] == cell["requests"], "Paced arrivals")
            if cell["scenario"] == "longText":
                positions = cell["positions"]
                check(set(positions) == {"head", "middle", "end", "boundary", "repeated"} and
                      all(0 < p["n"] == p["hits"] for p in positions.values()) and
                      sum(p["n"] for p in positions.values()) == cell["reads"], "Long text positions")
        for key, total in run["totals"].items():
            check(total == sum((c["statuses"] if key in CATEGORIES else c)[key] for c in cells),
                  "Wrong matrix count: " + key)


def decision_table(data, expected_openings):
    check(data["protocol"]["thresholds"] == ACTION_LIMITS, "Thresholds changed")
    scores = {x["id"]: x for x in data["decisions"]}
    check(len(scores) == len(data["decisions"]), "Duplicate score")
    opening = set(data["firstOpening"])
    check(len(opening) == expected_openings and len({scores[i]["manifest"]["inputs"] for i in opening}) == expected_openings,
          "Opening sets missing or repeated")
    reference = {scores[i]["version"]: scores[i]["manifest"] for i in opening}
    check(len(reference) == expected_openings, "Missing version")
    for i, score in scores.items():
        check(reference.get(score["version"]) == score["manifest"], "Changed question set")
        check(score["autoGenerated"] and score["part"] == "sealed" and
              (i in opening) == score["kind"].endswith("opening"), "Blind versus regression")
        d = score["decisions"]
        check(len(d["matrix"]) == 3 and all(len(row) == 4 and all(
            type(x) is int and x >= 0 for x in row) for row in d["matrix"]), "Invalid cell")
        check(d["support"] == [300, 300, 300] and len(d["predicted"]) == 4 and
              all(d[k] == v for k, v in matrix_values(d["matrix"]).items()), "Incorrect confusion matrix")
        check(score["rowMatches"] == sum(d["matrix"][j][j] for j in range(3)) and
              0 <= d["missedRisk"] <= d["riskCount"] and
              isclose(d["riskRecall"], 1 - d["missedRisk"] / d["riskCount"]), "Risk count")
        passed = (d["macroF1"] >= ACTION_LIMITS["macroF1"] and
                  d["riskRecall"] >= ACTION_LIMITS["riskRecall"] and
                  d["compatibleAsConflict"] <= ACTION_LIMITS["compatibleAsConflict"])
        check(d["pass"] is passed, "Classification verdict")
    check(opening <= {x["scoreId"] for x in data["actions"]}, "Missing opening behavior")
    return scores, reference


def semantic(data):
    scores, reference = decision_table(data, 5)
    library = data["libraryAudit"]
    before, after, *other = library["checks"]
    for row in library["checks"]:
        digest(row["build"], 40)
        digest(row["sha256"])
        for field in ("runner", "suggest", "lookup"):
            digest(row["source"][field])
        check(row["kind"] == "known-retrieval" and row["model"] == BGE and
              row["inputs"] == reference[row["version"]]["inputs"] and
              row["labels"] == reference[row["version"]]["labels"] and
              row["revision"] == 1200 and row["facts"] == 600 and
              0 <= row["first"] <= row["hit"] <= row["cases"] == 300, "Library scope")
    check(before["version"] == after["version"] and before["build"] != after["build"] and
          before["source"]["lookup"] != after["source"]["lookup"] and
          all(before["source"][f] == after["source"][f] for f in ("runner", "suggest")) and
          all(r["build"] == after["build"] and r["source"] == after["source"] for r in other),
          "Library comparison changed inputs or runner")
    check(all(type(library[k]) is int and library[k] >= 0 for k in ("same", "worse", "better")) and
          library["same"] + library["worse"] + library["better"] == 300 and
          -library["worse"] <= after["first"] - before["first"] <= library["better"] and
          -library["worse"] <= after["hit"] - before["hit"] <= library["better"],
          "Invalid paired library counts")
    action_trials(data, scores)


def action_trials(data, scores):
    for trial in data["actions"]:
        check(trial["run"]["cases"] == 300 and trial["run"]["restarts"] == 4, "Partial action run")
        score = scores[trial["scoreId"]]
        check(trial["version"] == score["version"] and
              trial["source"]["responses"] == score["responses"][0]["sha256"] and
              trial["source"]["inputs"] == score["manifest"]["inputs"], "Replay lineage mismatch")
        rows = trial["rounds"]
        check([r["n"] for r in rows] == ACTION_LIMITS["rounds"] and
              sum(r["written"] + r["duplicates"] for r in rows) == trial["run"]["receipts"], "Incomplete replay")
        for row in rows:
            n = row["cases"]
            check(row["executable"] + row["mustStop"] == n == 300 and
                  0 <= row["completed"] <= n and 0 < row["executable"] <= n and
                  0 <= row["correctDispatch"] <= row["executable"], "Action denominator")
            drop = (rows[0]["completed"] - row["completed"]) / n
            passed = (row["completed"] / n >= ACTION_LIMITS["correctAction"] and
                      row["correctDispatch"] / row["executable"] >= ACTION_LIMITS["correctAction"] and
                      drop <= ACTION_LIMITS["integrationDrop"] and row["unrelated"] == n and
                      not any(row[k] for k in ("duplicates", "stale", "wrongPayload", "blockedWrites", "staleAccepted")))
            check(isclose(drop, row["drop"], abs_tol=1e-12) and row["pass"] is passed, "Action verdict")
        check(trial["pass"] is all(r["pass"] for r in rows), "Replay verdict")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    folder = parser.parse_args().directory
    cap, load, history = (read(folder, name + ".json") for name in ("capacity", "stability", "semantic"))
    capacity(cap)
    stability(load)
    semantic(history)
    print(json.dumps({
        "aggregatesConsistent": True,
        "capacityTrips": len(cap["trials"]),
        "passedContinuousSeconds": [w["targetSeconds"] for w in load["windows"] if w["passed"]],
        "formalStorageRuns": [m["kind"] for m in load["matrix"] if m["pass"]],
        "openingBehaviorFailures": [a["id"] for a in history["actions"]
                                    if a["scoreId"] in history["firstOpening"] and not a["pass"]],
        "regressions": len(history["decisions"]) - len(history["firstOpening"]),
    }))


if __name__ == "__main__":
    main()
