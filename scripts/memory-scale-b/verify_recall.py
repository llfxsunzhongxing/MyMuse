"""Offline cross-checks for published evidence. No DB or API credentials needed.

This checks aggregate identities and accounting across reports. Only the
private-log scorers can recompute the rankings, actions or request ledgers.
"""
import argparse
from collections import Counter
from datetime import datetime
from pathlib import Path

from audit_raw_ambiguity import BANDS, FIXTURES, layout_summary
from audit_sealed import LIMITS
from score_sealed import grade_kind
from prepare_cues import DOMAINS, SIZES
from run_matrix import WRITE_PAIR
from score_actions import PERSONAL_SEARCH, ranking_runner
from score_capacity import BGE, check, digest, numbers, timings
from score_conflict_panels import KNOWN, check_pair, verify as check_panels
from score_order import DESIGNS, SPEC
from score_cues import ORIGINAL, PINS, RUNNER
from score_cue_repeats import verify as verify_repeats
from score_hot_writes import phases, process_trial
import json
from score_plan_refresh import FINAL_SEARCH, SIZES as SIZES_REFRESH, verify as verify_refresh
from score_raw_pairs import HASHES, POSITIVE, NEGATIVE, VIEWS
from score_small_dialogue import verify as verify_small_dialogue
from score_process_pair import verify as verify_process_pair
from summarize_stops import verify as verify_stops
from summarize_write_stops import check_prefix, check_processes
from verify_aggregates import capacity_trials
from verify_batches import memory, verify as resource_windows
from verify_worker_batches import verify as worker_windows
from verify_followup import write_pair
from check_watermark import verify as verify_watermark
from prime_million import pair as check_preparation
from profile_lookup import verify as verify_lookup_profile
from verify_million import ledger, read_json


def transitions(before, after, changes, n):
    check(set(changes) == {"first", "hit"}, "Wrong paired measures")
    for key in changes:
        t = numbers(changes[key], ("kept", "lost", "gained"))
        check(sum(t.values()) <= n and t["kept"] + t["lost"] == before[key]
              and t["kept"] + t["gained"] == after[key], "Different paired totals")


# The independent panel was opened on the earlier frozen application. Later
# measurements use the same model and ANN plan, with a different lexical SQL plan.
def check_raw(report, size, build, *, expected_search=PERSONAL_SEARCH):
    old, new = report["baseline"], report["candidate"]
    check(digest(old["sha256"]) != digest(new["sha256"]) and new["build"] == build,
          "Reused result or mixed version")
    paired_plan(old["build"], build)
    for run, signature in ((old, ORIGINAL), (new, expected_search)):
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


def layout_rows(items):
    rows = Counter()
    for item in items:
        rows[item["arity"], tuple(item["weights"])] += item["copies"]
    return rows


def check_subtotals(total, parts):
    check(all(set(p) == set(total) for p in parts), "Inconsistent count fields")
    for key, value in total.items():
        values = [p[key] for p in parts]
        if isinstance(value, dict):
            check_subtotals(value, values)
        else:
            check(type(value) is int and value == sum(values), "Different category sums")


def check_counts(probe, report):
    size = report["candidate"]["size"]
    for analysis, name in zip(probe, ("baseline", "candidate"), strict=True):
        trial = report[name]
        check(analysis["kind"] == "source-multiplicity-v3" and analysis["corpus"] == FIXTURES[size][1]
              and analysis["predictions"] == trial["sha256"] and analysis["panel"] == HASHES[size]
              and set(analysis["groups"]) == set(POSITIVE), "Different multiplicity probe")
        for g in (*POSITIVE, None):
            group = analysis["total"] if not g else analysis["groups"][g]
            reference = trial["total"] if not g else trial["groups"][g]
            summary = layout_summary(group["layout"])
            check(all(group[k] == v for k, v in summary.items()) and
                  sum(int(k)*v for k,v in summary["promptSizes"].items()) == group["n"] and
                  (not g or all(item["arity"] == (2 if g == "dependency" else 1)
                                for item in group["layout"])), "Invalid fixed-list ceiling")
            lo, hi = group["minSupport"], group["maxSupport"]
            bands = group["buckets"]
            check(type(lo) is type(hi) is int and 1 <= lo <= hi <= FIXTURES[size][3]
                  and set(bands) == set(BANDS) and sum(v["n"] for v in bands.values())
                  == group["n"] == (150 if g else 900), "Missing ambiguity band")
            clarifications = (reference["clarification"] if g else
                              sum(trial["groups"][name]["clarification"] for name in POSITIVE))
            check(sum(v["clarify"] for v in bands.values()) == clarifications,
                  "Clarification totals differ")
            unique = group["deduplicated"]
            left = group["n"] - unique["n"]
            check(unique["n"] == group["distinctTargets"] and
                  0 <= numbers(unique, ("changedRepeats",))["changedRepeats"] <= left,
                  "Inconsistent repeated targets")
            for part in [unique, *bands.values()]:
                num = numbers(part, ("n",))["n"]
                if part is not unique:
                    check(numbers(part, ("clarify",))["clarify"] + part["strict"]["hit"] <= num,
                          "Invalid clarification count")
                for view in VIEWS:
                    score = numbers(part[view], ("first", "hit"))
                    check(score["first"] <= score["hit"] <= num, "Impossible ambiguity result")
                for k in ("first","hit"):
                    check(part["strict"][k] <= part["direct"][k] <= part["choices"][k],
                          "Inconsistent ambiguity views")
            for view in VIEWS:
                for key in ("first", "hit"):
                    check(sum(b[view][key] for b in bands.values()) == reference[view][key]
                          and 0 <= reference[view][key] - unique[view][key] <= left,
                          "Ambiguity totals differ")
        total, groups = analysis["total"], list(analysis["groups"].values())
        for key in ("distinctPrompts","promptsWithDifferentTargets","distinctTargets","completeListCeiling"):
            check(total[key] == sum(g[key] for g in groups), "Different prompt subtotals")
        check(total["minSupport"] == min(g["minSupport"] for g in groups) and
              total["maxSupport"] == max(g["maxSupport"] for g in groups),
              "Different support range")
        for bucket in BANDS:
            check_subtotals(total["buckets"][bucket], [g["buckets"][bucket] for g in groups])
        for field in ("deduplicated","fixedListCeiling"):
            check_subtotals(total[field], [g[field] for g in groups])
        check(layout_rows(total["layout"]) ==
              layout_rows(item for g in groups for item in g["layout"]), "Different target layout")
    for old, new in [(probe[0]["total"],probe[1]["total"]),
                     *((probe[0]["groups"][g],probe[1]["groups"][g]) for g in POSITIVE)]:
        check(all(old[k] == new[k] for k in ("layout", "minSupport", "maxSupport")) and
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


def check_replay_ranks(rows, cases):
    check(set(rows) == {"rules","lexical","exact","ann","natural","hybrid"}, "Missing comparison")
    for row in rows.values():
        scores = numbers(row, ("first","hit"))
        first, hit = scores["first"], scores["hit"]
        # Non-leading retrievals have a reciprocal rank from 1/8 to 1/2.
        rest = hit - first
        mrr = numbers(row, ("mrr",), True)["mrr"]
        check(first <= hit <= cases and row["hitRate"] == hit/cases and
              first + rest/8 - 1e-8 <= mrr*cases <= first + rest/2 + 1e-8,
              "Impossible comparison ranks")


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
    check(run["corpus"] == 600 and type(run["usedIndex"]) is bool and source["families"] == 150
          and numbers(run, ("seconds",), True)["seconds"] > 0, "Wrong recovery scope or index label")
    for value in (report["digest"],report["scorer"],head["inputs"]):
        digest(value)
    check_replay_ranks(report["retrieval"], run["cases"])
    check(all(r["verified"] <= report["retrieval"]["hybrid"]["first"] for r in report["rounds"]),
          "Action not supported by the top hybrid evidence")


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


def verify_small(folder, *, optimized=False):
    prefix = "optimized-" if optimized else ""
    expected_search = FINAL_SEARCH if optimized else PERSONAL_SEARCH
    # These pairs are useful on their own, even while a larger experiment
    # is unavailable. The historical document pins both question lists.
    source = folder.parent / "2026-12-25-memory-scale" / "capacity.json"
    prior = read_json(source.read_bytes())
    build = None
    runs = []
    for size in ("10k", "100kv4"):
        raw = read_json((folder / f"{prefix}raw-{size}.json").read_bytes())
        small = read_json((folder / f"{prefix}small-{size}.json").read_bytes())
        current = small["build"]
        candidate = raw["candidate"]
        if build is None:
            build = current
        check(current == build and current["searchHash"] == expected_search and
              current["probes"] == 96 and current["candidates"] == 128 and
              current["backend"] == "ivfflat" and current["wakeOnCommit"] is True,
              "Mixed small test versions or plans")
        check_raw(raw, size, dict(build, exact=False, allowWidening=True),
                  expected_search=expected_search)
        check_counts(read_json((folder / f"{prefix}ambiguity-{size}.json").read_bytes()), raw)
        if optimized:
            control = read_json((folder / f"raw-{size}.json").read_bytes())
            check(control["baseline"] == raw["baseline"], "Different small control")
        check(prior["datasets"][size]["source"]["corpus"] == FIXTURES[size][1], "Wrong corpus")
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
            check(ledger(sql) == sql, "Unexpected SQL fields")
            memory(sample, shared=True)
            if offset < 2:
                side = small["assisted" if offset else "plain"]
                check(sql["count"] == 1200 + side["widened"] and
                      sql["controls"] == side["directChecks"], "Different vector or control count")
            else:
                check(sql["controls"] == 0, "Unexpected HTTP control query")
        for key in ("concurrency1","concurrency8"):
            check(small["http"][key]["n"] == 144, "Short HTTP sample")
        check(small["http"]["accepted"]["n"] == small["http"]["visible"]["n"] == 25,
              "Short visibility run")
        runs.append(small)
    distinct_small_runs(runs)
    capacity_trials(dict(datasets=prior["datasets"],trials=runs))
    if optimized:
        return build  # The independent clarification test only ran on the frozen build.
    conversation = read_json((folder / "small-dialogue.json").read_bytes())
    check("reviews" in conversation, "Missing date ambiguity checks")
    verify_small_dialogue(conversation, runs[-1])
    return build


def verify_http_repeats(report, trial):
    check(report["kind"] == "mymuse.capacity-http-repeat.v1" and report["size"] == trial["size"]
          and report["control"] == trial["sourceDigests"] and report["build"] == trial["build"]
          and len(report["repeats"]) == 2, "Unexpected HTTP comparison")
    when = datetime.fromisoformat(trial["http"]["at"])
    ids = {*trial["qualityRuns"], trial["httpRun"]}
    files = set(report["control"])
    for run in report["repeats"]:
        n = numbers(run, ("httpRun",))["httpRun"]
        check(n > 0 and n not in ids and digest(run["sha256"]) not in files,
              "Repeated HTTP measurements")
        ids.add(n)
        files.add(run["sha256"])
        http = run["http"]
        current = datetime.fromisoformat(http["at"])
        counters = numbers(http, ("issued","errors","degraded","paused","stale","crossScope","outstanding"))
        check(when < current and http["facts"] == trial["http"]["facts"]
              and http["chunks"] == trial["http"]["chunks"]
              and counters["issued"] >= 346 and counters["paused"] <= counters["issued"]
              and not any(counters[k] for k in ("errors","degraded","stale","crossScope","outstanding")),
              "Invalid HTTP observation")
        for key in ("concurrency1","concurrency8","visible","accepted"):
            timed = key.startswith("concurrency")
            check(timings(http[key]) == http[key] and http[key]["n"] == (144 if timed else 25)
                  and (not timed or "p99" in http[key]), "Changed HTTP sample count or timing")
        check(ledger(run["sql"]) == run["sql"] and run["sql"]["controls"] == 0, "Invalid HTTP SQL")
        memory(run["worker"], True)
        when = current
    return [r["sha256"] for r in report["repeats"]]


def verify_plans(first, second, large):
    # Small rerun CLI added in a tools-only commit. Pin the application
    # fingerprint, the probe widths, and all other fields of the read plan.
    check(first["searchHash"] == PERSONAL_SEARCH and first["probes"] == 96
          and first["revision"] not in (second["revision"], large["revision"])
          and second == dict(first, searchHash=FINAL_SEARCH, revision=second["revision"])
          and large == dict(second, probes=48, revision=large["revision"]),
          "Different search plan or unexpected application snapshot")
    return dict(first, probes=48, exact=False, allowWidening=True)


def verify(folder):
    def load(name):
        return read_json((folder/(name+".json")).read_bytes())
    main = load("million")
    prior = load("preparation")
    stage = load("final-preparation")
    check_preparation(prior, main["postgres"][0])
    check_preparation(stage, main["postgres"][0])
    check(datetime.fromisoformat(prior["after"]["at"]) < datetime.fromisoformat(stage["before"]["at"])
          and stage["revision"] == main["capacity"]["build"]["revision"],
          "Missing final preparation or reusing earlier readings")
    with_docker = (folder/"meters.json").exists()
    check(with_docker != (folder/"workers.json").exists(),
          "Require exactly one source of batch measurements")
    application = (folder/"million.json").read_bytes()
    if with_docker:
        resource_windows(application,load("meters"))
    else:
        worker_windows(application,load("workers"))
    # Capacity score normalizes away these two already-checked flags.
    build = dict(main["capacity"]["build"], exact=False, allowWidening=True)
    raw = load("raw-1m")
    complete = [r["sha256"] for r in main["postgres"]] + [raw["baseline"]["sha256"]]
    check(main["capacity"]["sourceDigests"][0] == raw["candidate"]["sha256"],
          "Changed primary run")
    check_counts(load("ambiguity"),raw)
    check_raw(raw, "1m", build, expected_search=FINAL_SEARCH)
    frozen = verify_plans(verify_small(folder), verify_small(folder, optimized=True),
                          main["capacity"]["build"])
    small_tests = [load(prefix+"small-"+s) for prefix in ("", "optimized-")
                   for s in SIZES_REFRESH[:2]]
    distinct_small_runs(small_tests)
    complete.extend(verify_http_repeats(load("http-10k"),load("optimized-small-10k")))
    for test in small_tests:
        complete.extend(test["sourceDigests"])
    complete.extend(load("raw-"+s)["baseline"]["sha256"] for s in SIZES_REFRESH[:2])
    verify_lookup_profile(load("lookup-plans"), main["postgres"][0]["session"], build["revision"])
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
        panel = load(part)
        cues(panel, part, frozen, panels)
        complete.extend(t["sha256"] for t in panel["trials"])
    regression = load("rerun-holdout")
    cues(regression, "holdout", build, panels)
    check(regression["trials"][0] == load("holdout")["trials"][0],
          "Different control in post-freeze regression")
    complete.append(regression["trials"][-1]["sha256"])
    complete.extend(verify_repeats(load("repeat-timings"), regression))
    earlier = load("hot-writes")
    check_writes(earlier)
    used = {earlier["fault"]["raw"], earlier["repeatFault"]["raw"],
            *(p["sha256"] for p in earlier["processTrials"]),
            *(r["raw"] for r in earlier["paired"])}
    stopped = load("background-interrupted")
    first = load("background-probes")
    before = check_prefix(stopped)
    verify_process_pair(first, stopped["revision"])
    before.update([first["fault"]["raw"], *(p["sha256"] for p in first["trials"])])
    check(len(before) == 10 and used.isdisjoint(before), "Reused historical pressure probes")
    retry = load("refresh-interrupted")
    halted = check_prefix(retry)
    after = check_processes(load("refresh-probes"), retry["revision"])
    report = load("refresh-writes")
    write_pair(report, background=True, only_32=True)
    verify_watermark(load("watermark"), retry["revision"], report["revision"],
                     main["postgres"][0]["session"])
    checks = {r["sha256"] for r in report["cells"]}
    check(len(used | before | halted | after | checks) ==
          sum(map(len, (used, before, halted, after, checks)))
          and len({report["revision"], retry["revision"], stopped["revision"]}) == 3
          and report["environment"] == retry["environment"] == stopped["environment"] == earlier["environment"]
          and datetime.fromisoformat(report["cells"][0]["firstAt"]) >=
              datetime.fromisoformat(retry["prefix"][-1]["finishedAt"])
          and datetime.fromisoformat(retry["prefix"][0]["firstAt"]) >=
              datetime.fromisoformat(stopped["prefix"][-1]["finishedAt"]),
          "Mixed pressure history, revision, intervals or environment")
    for cell in report["cells"]:
        phases({**cell, "assertions":dict(lostUpdates=cell["lostUpdates"])}, cell["coordinated"])
    repeat = load("refresh-ranks")
    original = {s: load("raw-"+s) for s in SIZES_REFRESH[:2]}
    verify_refresh(repeat, original, report["revision"], small_only=True)
    complete.extend(r["after"] for r in repeat["tests"].values())
    post = load("lookup-ranks")
    verify_refresh(post, original, small_tests[-1]["build"]["revision"],
                   small_only=True, after_lookup=True)
    for size, trial in zip(SIZES_REFRESH[:2], small_tests[-2:], strict=True):
        proof = post["tests"][size]
        check(proof["previousRanks"] == repeat["tests"][size]["previousRanks"]
              and proof["after"] == trial["sourceDigests"][0] and proof["sql"] == trial["sql"][0]
              and proof["workers"] == trial["workers"][0]
              and proof["seconds"] == trial["plain"]["seconds"],
              "Final rank comparison did not use the measured small trials")
    verify_stops(load("interrupted"), main["postgres"][0]["session"], frozen["revision"],
                 complete=complete)
    for name in KNOWN:
        check_actions(load("actions-"+name),panels["regressions"]["rg2-"+name])
    return frozen["revision"], report["revision"], build["revision"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--small-only", action="store_true",
                        help="Check only the two smaller scopes against the archived inputs")
    args = parser.parse_args()
    if args.small_only:
        print("Verified 10k and 100k recall and capacity for", verify_small(args.folder)["revision"])
    else:
        frozen, writes, final = verify(args.folder)
        print("Verified frozen recall and actions", frozen, "write repair", writes,
              "and final million read plan", final)
