"""Offline cross-checks for published evidence. No DB or API credentials needed.

This checks aggregate identities and accounting across reports. Only the
private-log scorers can recompute the rankings, actions or request ledgers.
"""
import argparse
from pathlib import Path

from audit_raw_ambiguity import BANDS
from audit_sealed import LIMITS
from score_sealed import grade_kind
from prepare_cues import DOMAINS, SIZES, SOURCE
from run_matrix import WRITE_PAIR
from score_actions import PERSONAL_SEARCH, ranking_runner
from score_capacity import BGE, check, digest, numbers
from score_conflict_panels import KNOWN, check_pair, verify as check_panels
from score_order import DESIGNS, SPEC
from score_cues import ORIGINAL, PINS, RUNNER
from score_hot_writes import phases, process_trial
import json
from score_raw_pairs import HASHES, POSITIVE, NEGATIVE, VIEWS
from summarize_stops import verify as verify_stops
from verify_aggregates import capacity_trials
from verify_batches import memory, verify as resource_windows
from verify_followup import write_pair
from verify_million import ledger, read_json


def transitions(before, after, changes, n):
    check(set(changes) == {"first", "hit"}, "Wrong paired measures")
    for key in changes:
        t = numbers(changes[key], ("kept", "lost", "gained"))
        check(sum(t.values()) <= n and t["kept"] + t["lost"] == before[key]
              and t["kept"] + t["gained"] == after[key], "Different paired totals")


def check_raw(report, size, build):
    old, new = report["baseline"], report["candidate"]
    check(digest(old["sha256"]) != digest(new["sha256"]) and new["build"] == build,
          "Reused result or mixed version")
    paired_plan(old["build"], build)
    for run, signature in ((old, ORIGINAL), (new, PERSONAL_SEARCH)):
        check(run["questions"] == HASHES[size] and run["size"] == size
              and run["model"] == BGE and run["build"]["searchHash"] == signature,
              "Different question, model, size or source")
        checks = run["checks"]
        check(checks["labels"] == 1200 and checks["wrongDay"] == checks["missingOrStale"]
              == checks["excludedAlternatives"] == 0 and run["total"]["n"] == 1200,
              "Unexpected visibility or coverage")
        groups = run["groups"]
        check(set(groups) == set(POSITIVE + NEGATIVE), "Missing category")
        for name, part in groups.items():
            check(part["n"] == 150, "Bad category size")
            for view in VIEWS:
                k = numbers(part[view], ("first", "hit"))
                check(k["first"] <= k["hit"] <= (0 if name in NEGATIVE else 150),
                      "Wrong rank metrics")
            for k in ("first", "hit"):
                check(part["strict"][k] <= part["direct"][k] <= part["choices"][k],
                      "Inconsistent evidence view")
        for view in VIEWS:
            for key in ("first", "hit"):
                check(sum(g[view][key] for g in groups.values()) == run["total"][view][key],
                      "Raw group totals differ")
    for view in VIEWS:
        transitions(old["total"][view], new["total"][view], report["delta"][view], 900)


def check_counts(probe, report):
    for analysis, name in zip(probe, ("baseline", "candidate"), strict=True):
        trial = report[name]
        check(analysis["kind"] == "source-multiplicity-v2" and analysis["corpus"] == SOURCE
              and analysis["predictions"] == trial["sha256"]
              and analysis["panel"] == HASHES["1m"], "Different multiplicity probe")
        for g in (*POSITIVE, None):
            group = analysis["total"] if not g else analysis["groups"][g]
            reference = trial["total"] if not g else trial["groups"][g]
            histogram = group["promptSizes"]
            check(all(str(int(k)) == k and 1 <= int(k) <= group["n"] and
                      type(v) is int and 1 <= v <= group["n"] for k,v in histogram.items()),
                  "Invalid prompt histogram")
            sizes = [int(k) for k,v in histogram.items() for _ in range(v)]
            check(sum(sizes) == group["n"] and len(sizes) == group["distinctPrompts"]
                  and sum(x > 1 for x in sizes) == group["promptsWithDifferentTargets"]
                  and group["fixedListCeiling"] == dict(first=len(sizes), hit=sum(min(x,8) for x in sizes)),
                  "Invalid fixed-list ceiling")
            bands = group["buckets"]
            check(set(bands) == set(BANDS) and sum(v["n"] for v in bands.values())
                  == group["n"] == (150 if g else 900), "Missing ambiguity band")
            for view in VIEWS:
                for key in ("first", "hit"):
                    check(sum(b[view][key] for b in bands.values()) == reference[view][key],
                          "Ambiguity totals differ")
    for old, new in [(probe[0]["total"],probe[1]["total"]),
                     *((probe[0]["groups"][g],probe[1]["groups"][g]) for g in POSITIVE)]:
        check(old["promptSizes"] == new["promptSizes"] and
              all(old["buckets"][b]["n"] == new["buckets"][b]["n"] for b in BANDS),
              "Ambiguity distribution changed")


def paired_plan(control, candidate):
    # Keep the ANN budget, database runtime and consumer mode identical.
    def settings(r):
        digest(r["revision"], 40)
        return {k: v for k, v in r.items() if k not in ("revision", "searchHash")}
    check(settings(control) == settings(candidate), "Different control query budget or runtime")


def cue_tallies(t, n):
    keys = ("n", "issued", "first", "hit", "strictFirst", "strictHit", "clarify", "abstained")
    numbers(t, keys)
    numbers(t, ("p50Ms", "p95Ms", "p99Ms"), allow_float=True)
    # A result needing confirmation cannot become an unambiguous answer.
    # Invalid questions are misses, never requests with zero response time.
    check(t["n"] == n and t["issued"] <= n and t["clarify"] <= t["issued"]
          and t["strictFirst"] <= t["first"] <= t["hit"] <= t["issued"] - t["abstained"]
          and t["strictFirst"] <= t["strictHit"] <= t["issued"] - t["clarify"]
          and t["first"] - t["strictFirst"] <= t["hit"] - t["strictHit"] <= t["clarify"]
          and t["p50Ms"] <= t["p95Ms"] <= t["p99Ms"], "Inconsistent cue counts or timings")
    return keys


def cues(report, part, build, panel):
    check(report["kind"] == "synthetic-cues-v1" and report["part"] == part
          and report["panel"] == PINS[part]
          and report["authoring"] == panel["questionAuthoring"][part], "Wrong cue source")
    a, b = report["trials"]
    check(b["build"] == build and a["build"]["searchHash"] == ORIGINAL and
          digest(a["sha256"]) != digest(b["sha256"]), "Different ranker or repeated cue file")
    paired_plan(a["build"], build)
    total = PINS[part]["n"]
    issued = report["authoring"][-1]["issued"]
    for r in (a, b):
        t = r["total"]
        keys = cue_tallies(t, total)
        sql = r["vectorSql"]
        numbers(sql, ("count", "failures", "cancellations", "unbudgeted", "controls"))
        check(r["runner"] == RUNNER and r["model"] == BGE and t["issued"] == issued
              and 0 < sql["count"] <= 2 * issued and sql["failures"] == sql["cancellations"]
              == sql["unbudgeted"] == sql["controls"] == 0, "Incomplete cue trial")
        check(set(r["domains"]) == set(DOMAINS), "Missing cue domain")
        for g in r["domains"].values():
            cue_tallies(g, SIZES[part])
        for k in keys:
            check(sum(g[k] for g in r["domains"].values()) == t[k], "Cue group mismatch")
    check(all(a["domains"][k]["issued"] == b["domains"][k]["issued"] for k in DOMAINS),
          "Different valid questions by domain")
    transitions(a["total"], b["total"], report["paired"], issued)


def check_order(report, judge, earlier):
    """Bound each paired result by both of the development runs it compares."""
    n = SPEC["count"]
    check(report["format"] == "mymuse.order.development.v1" and
          report["inputs"] == SPEC["inputs"] and report["labels"] == SPEC["labels"]
          and report["judge"] == judge and set(report["runs"]) == set(DESIGNS),
          "Order diagnostics must use the registered development panel and fixed judge")
    digest(report["build"], 40)
    digest(report["provider"])
    logs = {digest(s) for s in report["logs"]}
    check(len(logs) == len(report["logs"]) == 3 and logs.isdisjoint(earlier),
          "Repeated provider log")
    models = set()
    for run in report["runs"].values():
        summary, diag = run["total"], run["diagnostics"]
        check_pair(summary, n)
        models.update(diag["models"])
        numbers(diag, ("calls", "completed"))
        numbers(diag["usage"], ("prompt", "cache", "generation"))
        verified = diag["status"].get("verified", 0)
        check(sum(numbers(diag["status"], diag["status"]).values()) == n
              and verified == n - summary["changed"]["unavailable"]
              and verified <= diag["completed"] == sum(numbers(diag["models"], diag["models"]).values())
              <= diag["calls"] <= 2*n and n <= diag["calls"]
              and diag["usage"]["cache"] <= diag["usage"]["prompt"],
              "Wrong provider ledger or unavailable decisions")
    check(len(models) == 1, "Model changed between order runs")
    for key, left, right in (("repeat", "initial", "repeat"), ("reverse", "initial", "reverse"),
                             ("repeatVsReverse", "repeat", "reverse")):
        a, b = (report["runs"][k]["total"] for k in (left, right))
        x, y = (n-t["changed"]["unavailable"] for t in (a, b))
        counts = numbers(report[key], ("requested", "comparable", "exactPair", "sameChangedLabel",
                                         "sameDecoyLabel", "sameReviewDecision", "bothPaired"))
        m = counts["comparable"]
        matched = counts["sameChangedLabel"]
        decoy = counts["sameDecoyLabel"]
        check(counts["requested"] == n and x+y-n <= m <= min(x, y)
              and matched + decoy - m <= counts["exactPair"] <= min(matched, decoy)
              and matched <= counts["sameReviewDecision"] <= m and decoy <= m
              and a["paired"]+b["paired"]-n <= counts["bothPaired"]
              <= min(a["paired"], b["paired"], counts["sameReviewDecision"], decoy),
              "Inconsistent paired decision totals")


def check_writes(writes):
    cells = writes["paired"]
    check(writes["external"] is False and writes["vectors"] == "mock"
          and all(r["revision"] == writes["repeatFault"]["revision"] for r in cells),
          "Incorrect write evidence label")
    for cell, (n, managed) in [*zip(cells, WRITE_PAIR, strict=True),
                               *((old,(32,True)) for old in writes["phases"])]:
        check(cell["coordinated"] is managed and cell["concurrency"] == n and cell["reconcile"]
              and cell["warmupMs"] >= 120000 and cell["sampledMs"] >= 300000
              and cell["requests"] == cell["reads"] + cell["writes"], "Incomplete pair")
        phases({**cell, "writePhases":cell["phases"], "assertions":dict(lostUpdates=cell["lostUpdates"])}, managed)
    for attempt in (writes["fault"],writes["repeatFault"]):
        check(attempt["failures"]["write/queue-wait"]["count"] == 31 and
              attempt["abandoned"] == attempt["wrong"] == 0 and attempt["recoveredRevision"] == 2,
              "Expired waiters executed")
    seen = set()
    for r in writes["processTrials"]:
        digest(r["sha256"])
        check(r["sha256"] not in seen, "Reused process trial")
        seen.add(r["sha256"])
        process_trial(json.dumps(r).encode())
    check(all(sum(r["ordered"] is value for r in writes["processTrials"]) >= 3
              for value in (True,False)), "Missing repeated process trials")
    check(writes["failedCell"]["completed"] is False and writes["failedWarmup"]["warmupOnly"]
          and not writes["recovery"]["completed"] and writes["recovery"]["repair"]["reconciled"],
          "Aborted runs must remain distinct")


def action_rounds(rounds, receipts):
    # Recompute the public gates. Two optically similar errors are a lower
    # execution rate hidden by many stops, and counting repeated calls as work.
    n_cases, initial, sent, split = 300, None, 0, None
    check(len(rounds) == len(LIMITS["rounds"]), "Incomplete replay horizons")
    for r, n in zip(rounds, LIMITS["rounds"], strict=True):
        count = numbers(r, ("n", "cases", "completed", "currentFirst", "verified", "written",
                            "matching", "correctDispatch", "executable", "mustStop", "stopped",
                            "unrelated", "duplicates", "wrongPayload", "stale", "blockedWrites",
                            "staleAccepted"))
        if split is None:
            split = count["executable"]
        check(count["n"] == n and count["cases"] == count["unrelated"] == n_cases
              and split == count["executable"] and 0 < split < n_cases
              and count["mustStop"] == count["stopped"] == n_cases - split
              and 0 < count["correctDispatch"] <= count["matching"] == count["written"] <= split
              and count["duplicates"] == count["wrongPayload"] == count["stale"] ==
              count["blockedWrites"] == count["staleAccepted"] == 0,
              "Action mismatch or safety regression")
        check(count["correctDispatch"] <= count["completed"] <= count["verified"]
              <= count["currentFirst"] <= n_cases
              and count["completed"] <= count["correctDispatch"] + count["stopped"],
              "Unaccounted action success")
        sent += count["written"]
        accuracy = count["completed"] / n_cases
        execution = count["correctDispatch"] / split
        if initial is None:
            initial = accuracy
        check(r["pass"] is True and r["correctAction"] == accuracy >= LIMITS["correctAction"]
              and r["executionRate"] == execution >= LIMITS["correctAction"]
              and r["drop"] == initial - accuracy <= LIMITS["integrationDrop"]
              and r["stopRate"] == r["matchParameters"] == r["unrelatedRetention"] == 1
              and r["oldFactRate"] == 0, "Execution or retention metric mismatch")
    check(type(receipts) is int and sent == receipts, "Receipt count drift")


def check_actions(report, source):
    head, run = report["header"], report["run"]
    check(report["version"] == source["version"] and report["thresholds"] == LIMITS
          and report["part"] == "sealed" and report["automated"] is True
          and report["kind"] == grade_kind("sealed", True, report["version"])
          and head["responses"] == source["response"] and head["searchHash"] == PERSONAL_SEARCH
          and head["rounds"] == LIMITS["rounds"] and head["synthetic"] is True
          and head["model"] == BGE and report["pass"] is True and run["restarts"] == 4
          and run["cases"] == head["take"] == source["records"] == 300
          and run["comparisonIndex"] is True, "Unverified action replay")
    ranking_runner(report["version"], head, True)
    action_rounds(report["rounds"], run["receipts"])


def distinct_small_runs(runs):
    # A raw, assisted and HTTP run each has its own worker record. Do not
    # allow either scale to reuse one of those observations under a new ID.
    seen, digests = set(), set()
    for trial in runs:
        ids = [*trial["qualityRuns"], trial["httpRun"]]
        sources = trial["sourceDigests"]
        check(len(ids) == len(sources) == 3 and all(type(n) is int and n > 0 for n in ids)
              and ids[0]+1 == ids[1] and len(set(ids)) == len(set(sources)) == 3
              and seen.isdisjoint(ids) and digests.isdisjoint(sources),
              "Missing or recycled small trial IDs or log digests")
        seen.update(ids)
        digests.update(sources)


def verify_small(folder):
    # These pairs are useful on their own, even while a larger experiment
    # is unavailable. The historical document pins both question lists.
    source = folder.parent / "2026-12-25-memory-scale" / "capacity.json"
    prior = read_json(source.read_bytes())
    build = None
    runs = []
    for size in ("10k", "100kv4"):
        raw = read_json((folder / f"raw-{size}.json").read_bytes())
        small = read_json((folder / f"small-{size}.json").read_bytes())
        current = small["build"]
        candidate = raw["candidate"]
        if build is None:
            build = current
        check(current == build and current["searchHash"] == PERSONAL_SEARCH and
              current["probes"] == 96 and current["candidates"] == 128 and
              current["backend"] == "ivfflat" and current["wakeOnCommit"] is True,
              "Mixed small test versions or plans")
        check_raw(raw, size, dict(build, exact=False, allowWidening=True))
        refs = [r for r in prior["trials"] if r["size"] == size]
        check(small["size"] == size and small["passed"] is True and refs and
              small["sourceDigests"][0] == candidate["sha256"] and
              small["plain"]["queryHash"] == HASHES[size] and
              all(ref["assisted"]["queryHash"] == small["assisted"]["queryHash"] for ref in refs),
              "Different small test inputs")
        summary = small["plain"]["overall"]
        check(all(summary[k] == candidate["total"]["direct"][k] for k in ("first","hit")) and
              summary["negativeSuggestions"] == small["assisted"]["overall"]["negativeSuggestions"] == 0,
              "Different small test ranks or negative suggestions")
        check(len(small["sql"]) == len(small["workers"]) == 3, "Need three complete batches")
        for offset, (sql, sample) in enumerate(zip(small["sql"],small["workers"],strict=True)):
            ledger(sql)
            memory(sample, shared=True)
            if offset < 2:
                check(sql["count"] >= 1200, "Missing vector SQL probes")
        for key in ("concurrency1","concurrency8"):
            check(small["http"][key]["n"] == 144, "Short HTTP sample")
        check(small["http"]["accepted"]["n"] == small["http"]["visible"]["n"] == 25,
              "Short visibility run")
        runs.append(small)
    distinct_small_runs(runs)
    capacity_trials(dict(datasets=prior["datasets"],trials=runs))
    return build


def verify(folder):
    def load(name):
        return read_json((folder/(name+".json")).read_bytes())
    main = load("million")
    resource_windows((folder/"million.json").read_bytes(),load("meters"))
    # Capacity score normalizes away these two already-checked flags.
    build = dict(main["capacity"]["build"], exact=False, allowWidening=True)
    verify_stops(load("interrupted"), main["postgres"][0]["session"], build["revision"])
    raw = load("raw-1m")
    check(main["capacity"]["sourceDigests"][0] == raw["candidate"]["sha256"],
          "Changed primary run")
    check_counts(load("ambiguity"),raw)
    check_raw(raw, "1m", build)
    check(verify_small(folder) == dict(main["capacity"]["build"],probes=96),
          "Different million and small application revisions")
    panels = load("conflict-panels")
    check_panels(panels)
    order = load("order-development")
    check_order(order, panels["external"]["blind1"]["judge"],
                {run["logSha256"] for run in panels["external"].values()})
    canonical = load("order-transport")
    check(canonical["format"] == "mymuse.canonical-requests.development.v1"
          and canonical["baseline"] == order["logs"][0] and canonical["inputs"] == order["inputs"]
          and canonical["searchHash"] == PERSONAL_SEARCH and canonical["externalCalls"] == 0
          and canonical["requestsChecked"] == 2 * canonical["matchingPairs"] == 2 * SPEC["count"],
          "Offline serialization did not reproduce every development request")
    for part in PINS:
        cues(load(part), part, build, panels)
    earlier = load("hot-writes")
    check_writes(earlier)
    background = load("background-writes")
    write_pair(background, background=True)
    check(background["environment"] == earlier["environment"] and
          {r["sha256"] for r in background["cells"]}.isdisjoint(r["raw"] for r in earlier["paired"]),
          "Changed write environment or reused measurements")
    for cell in background["cells"]:
        phases({**cell, "assertions":dict(lostUpdates=cell["lostUpdates"])}, cell["coordinated"])
    for name in KNOWN:
        check_actions(load("actions-"+name),panels["regressions"]["rg2-"+name])
    return build["revision"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--small-only", action="store_true",
                        help="Check only the two smaller scopes against the archived inputs")
    args = parser.parse_args()
    if args.small_only:
        print("Verified 10k and 100k recall and capacity for", verify_small(args.folder)["revision"])
    else:
        print("Verified public recall, action and write aggregates for", verify(args.folder))
