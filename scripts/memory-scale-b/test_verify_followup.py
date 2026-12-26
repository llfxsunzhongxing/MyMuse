"""Selected failure cases for offline report verification."""
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from score_restart import summarize_phase
import verify_followup as vf
from verify_followup import billing, drain_breakdown, read_current, upper_bound, resources


class SummaryTests(unittest.TestCase):
    def test_duplicate_or_non_finite_metrics_are_never_accepted(self):
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            for bad in ('"x":1,"x":0', '"x":1e900', '"x":-Infinity', '"x":NaN'):
                (folder / "run.json").write_text('{"format":"mymuse.followup.v1",' + bad + '}',
                                                 encoding="utf-8")
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    read_current(folder, "run.json")

    def test_first_rank_bound_counts_shared_keys(self):
        a = dict(repetitions=4, topFrequency=2, contexts=2)
        b = dict(repetitions=1, topFrequency=1, contexts=1)
        summary = dict(distribution=[a,b], contexts=3, questions=9, top1UpperBound=5)
        self.assertEqual(upper_bound(summary, 9), 5)
        with self.assertRaisesRegex(ValueError, "first-rank"):
            upper_bound(dict(summary, top1UpperBound=3), 9)
        with self.assertRaisesRegex(ValueError, "frequencies"):
            upper_bound(dict(summary, distribution=[a,a]), 9)

    def test_unscored_development_and_retry_costs_cannot_be_dropped(self):
        rows = []
        scores = {}
        for i, size in ((823, 30), (826, 300), (834, 50)):
            sha = f"{i:064x}"
            if size == 300:
                scores[i] = dict(responses=[dict(sha256=sha)])
            cost = dict(requests=size + 1, retries=1, pricePerMillion=dict(cache=.04, prompt=2,
                        generation=8), tokens=dict(prompt=5, cache=3, generation=2),
                        peakCny=.00002012, attemptStatus=dict(verified=size, invalid=1),
                        models=dict(provider=size))
            rows.append(dict(id=i, sha256=sha, bill=cost))
        self.assertEqual(billing(rows, scores)["requests"], 383)
        with self.assertRaises(ValueError):
            billing(rows[1:], scores)
        rows[-1]["bill"]["tokens"]["cache"] = 12
        with self.assertRaisesRegex(ValueError, "Billing"):
            billing(rows, scores)

    def test_queue_drain_is_per_scope_and_excludes_task_cas(self):
        times = dict(count=100, meanMs=45.1, p50Ms=20, p95Ms=50, p99Ms=90, maxMs=2200)
        cell = dict(scenario="hotspot", writes=180, taskAttempts=40, taskAccepted=36,
                    factsAccepted=120, scopeDrainDelay=times)
        drain_breakdown(cell)
        drain_breakdown(dict(cell, scopeDrainDelay=dict(times, count=99, p99Ms=None)))
        for patch in (dict(taskAttempts=35), dict(taskAttempts=61), dict(scenario="dailyMixed")):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                drain_breakdown(dict(cell, **patch))
        for changes in (dict(count=0), dict(count=121), dict(count=99), dict(p99Ms=0),
                        dict(p99Ms=None), dict(p95Ms=12), dict(meanMs=2201)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                drain_breakdown(dict(cell, scopeDrainDelay=dict(times, **changes)))

    def test_rates_and_lock_samples_have_measured_denominators(self):
        cell = dict(requests=30011, factsAccepted=380, taskAccepted=20, throughputPerSecond=100.03,
                    measurement=dict(samples=29, drainTicks=1, sampledMs=300020),
                    usage=dict(rssMiB=dict(min=76, max=123, last=112),
                               heapUsedMiB=dict(max=44, last=30)),
                    storage=dict(lockSamples=30, samplesWithWait=2, maxConcurrentLockWaiters=1,
                                 bytesDelta=-4096, hitRate=.95, hits=950, reads=50,
                                 inserts=130, updates=690, deletes=180, tuplesPerAcceptedWrite=2.5))
        resources(cell)
        for k, x in (("lockSamples", 31), ("maxConcurrentLockWaiters", 0), ("hitRate", .98),
                     ("tuplesPerAcceptedWrite", 2.3)):
            with self.subTest(k=k), self.assertRaisesRegex(ValueError, "Storage"):
                resources(dict(cell, storage=dict(cell["storage"], **{k:x})))
        with self.assertRaisesRegex(ValueError, "rate"):
            resources(dict(cell, throughputPerSecond=100.04))


    def test_full_ranking_and_missing_expansions_use_different_counts(self):
        trial = dict(name="semantic", n=3, concurrency=1, hit=2, used=2, vector=3,
                     p50=75, p95=150, max=150, elapsed=270, pages=0, encoded=0, nodePeakMB=901,
                     providerAttempts=3, missingExpansion=[0], top1=1, wrongFirst=2, clarify=[1],
                     ranks=[1,3,0], distractors=[0,2,1],
                     stages=dict(expand=dict(n=3, sum=60, p95=40, max=40)))
        result = summarize_phase(trial, True)
        self.assertEqual([result[k] for k in ("attempts","unavailable","distractorAhead",
                                             "uncertainPair","top1")], [3,1,2,1,1])
        for altered in (dict(ranks=[1,3,9]), dict(top1=2), dict(wrongFirst=1),
                        dict(missingExpansion=[]), dict(clarify=[1,1])):
            with self.subTest(change=altered), self.assertRaises(ValueError):
                summarize_phase({**trial, **altered}, True)
        with self.assertRaisesRegex(ValueError, "Provider"):
            summarize_phase(trial, False)


class ReleasedEvidenceTests(unittest.TestCase):
    """Exercise the public, aggregate-only check against altered copies."""

    folder = Path(__file__).resolve().parents[2] / "docs/verification/2026-12-26-memory-scale"
    previous = folder.parent / "2026-12-25-memory-scale"

    def load(self, item):
        return read_current(self.folder, item + ".json")

    def test_separate_processes_and_initial_dialogue_cannot_be_replaced_by_a_rerun(self):
        old = vf.read(self.previous, "capacity.json")
        data = self.load("retrieval")
        vf.retrieval(data, old)
        for label, change in (
            ("restart", lambda d: d["replicas"].pop()),
            ("repeat", lambda d: d["replicas"].__setitem__(1, d["replicas"][0])),
            ("rank", lambda d: d["trials"][0]["plain"]["overall"].update(first=900)),
            ("old", lambda d: d.update(beforeDialogueFix=d["dialogue"])),
            ("duration", lambda d: d["replicas"][1]["wallToFirstMs"].__setitem__(0, 0)),
            ("clues", lambda d: d["occupied"][1]["proof"].update(checked=0)),
            ("focus", lambda d: d["knownRepeat"].update(focus=0)),
            ("source", lambda d: d["knownRepeat"].update(source="4"*64)),
            ("counts", lambda d: d["knownRepeat"]["totals"].update(n=33)),
            ("stops", lambda d: d["knownRepeat"]["stops"].update(other=33)),
            ("sideeffect", lambda d: d["knownRepeat"].update(actionsCreated=1)),
            ("policy", lambda d: d.update(beforePolicy=d["dialogue"])),
            ("repeat-after", lambda d: d.update(knownRepeatAfter=d["knownRepeat"])),
            ("stale", lambda d: d.update(dialogue=d["beforeDisplayPriority"]["dialogue"])),
            ("moving", lambda d: d["beforeDisplayPriority"]["replicas"].pop()),
            ("episode", lambda d: d["dialogue"][0]["totals"].update(first=999)),
            ("hidden", lambda d: d["beforeDialogueFix"][1]["groups"]["exact-id"].update(hidden=0)),
            ("zero", lambda d: d["dialogue"][1].update(tasksCreated=1)),
            ("paired", lambda d: d["openings"][1].pop("paired")),
            ("paired-source", lambda d: d["openings"][1]["paired"].update(baseline="a"*64)),
            ("fields", lambda d: d["openings"][1]["structured"]["exact-id"]["one"].update(later=800)),
        ):
            with self.subTest(label=label), self.assertRaises(ValueError):
                probe = deepcopy(data)
                change(probe)
                vf.retrieval(probe, old)

    def test_paced_or_partial_work_is_not_a_full_matrix(self):
        data = self.load("matrix")
        vf.combined_storage(data)
        for label, change in (
            ("continuous", lambda d: d.update(continuousSecondsClaimed=1)),
            ("duration", lambda d: d["matrix"]["cells"][0]["warmup"].update(sampledMs=3000)),
            ("count", lambda d: d["matrix"]["cells"].pop()),
            ("tasks", lambda d: d["matrix"]["cells"][0].update(taskAttempts=1)),
            ("drain", lambda d: d["matrix"]["cells"][0]["scopeDrainDelay"].update(count=0)),
            ("locks", lambda d: d["matrix"]["cells"][0].update(deadlocks=1)),
            ("load", lambda d: d["matrix"]["config"].update(rateLimit=50)),
            ("prefix", lambda d: d["backgroundWrites"].update(sourceRuns=[938] * 4)),
            ("partial", lambda d: d.pop("backgroundFailure")),
            ("errors", lambda d: d["backgroundFailure"].update(serverError=0)),
            ("cause", lambda d: d["backgroundFailure"].update(knownCause=True)),
            ("accept", lambda d: d["backgroundWrites"]["cells"][0].update(acceptedPerSecond=0)),
            ("mix", lambda d: d["backgroundWrites"].update(revision="0"*40)),
            ("reuse", lambda d: d["backgroundWrites"]["cells"][1].update(
                sha256=d["matrix"]["sources"][0]["sha256"])),
        ):
            with self.subTest(label=label), self.assertRaises(ValueError):
                probe = deepcopy(data)
                change(probe)
                vf.combined_storage(probe)

    def test_control_and_ledger_stay_bound_to_the_original_results(self):
        build = self.load("retrieval")["candidate"]
        old = vf.read(self.previous, "semantic.json")
        data = self.load("semantic")
        vf.semantic(data, old, build)
        for label, change in (
            ("open", lambda d: d.update(firstOpening=[827,840])),
            ("subset", lambda d: d["guardControl"]["prior"][-1].update(start=0)),
            ("coverage", lambda d: d["guardControl"]["previousErrors"]["uncertain"].update(n=0)),
            ("usage", lambda d: d["usage"].pop()),
            ("receipt", lambda d: d["actions"][-1]["rounds"][0].update(duplicates=1)),
            ("replay", lambda d: d["actions"][-1].update(scoreId=829)),
            ("calibration-pool", lambda d: d["calibration"][0].update(part="sealed")),
            ("calibration-swap", lambda d: d["calibration"].__setitem__(1,d["calibration"][-1])),
            ("calibration-result", lambda d: d["calibration"][0].update(rowMatches=300)),
            ("retrained", lambda d: d["calibration"][-1].update(kind="signal-calibration")),
            ("calibration-rule", lambda d: d["calibrationChecks"][0]["previous"].update(covered=1)),
            ("old-guard", lambda d: d["decisions"][-1]["responses"][0].update(judge="0"*64)),
            ("guard-result", lambda d: d["operationChecks"][-1]["table"]["choice"].update(compatible=1)),
            ("source-error", lambda d: d["operationChecks"][-1]["previous"].update(covered=0)),
            ("missing-decision", lambda d: d["decisions"].pop(-3)),
            ("stop-rate", lambda d: d["actions"][-1]["rounds"][1].update(stopRate=-1)),
            ("retrieval", lambda d: d["actions"][-1]["retrieval"]["hybrid"].update(mrr=2)),
            ("library setup", lambda d: d["libraryPreparation"]["failure"].update(queries=1)),
            ("library probe", lambda d: d["libraryPreparation"]["failure"]["tailProbe"].update(count=0)),
            ("library runner", lambda d: d["library"][0].update(build=vf.CANDIDATE)),
            ("library tail", lambda d: d["library"][1].update(tail=-1)),
            ("library outbox", lambda d: d["library"][2].update(processed=0)),
            ("regression version", lambda d: d["actions"][-1].update(revision=vf.CANDIDATE)),
            ("regression source", lambda d: d["actions"][-1].update(digest=d["actions"][-3]["digest"])),
            ("unknown", lambda d: d["library"][0].update(staleOrUnknown=1)),
        ):
            with self.subTest(label=label), self.assertRaises(ValueError):
                probe = deepcopy(data)
                change(probe)
                vf.semantic(probe, old, build)
        receipts = self.load("receipts")
        vf.receipts(receipts, build)
        receipts["runs"][-1]["groups"][1]["duplicates"] = 1
        with self.assertRaises(ValueError):
            vf.receipts(receipts, build)

    def test_cut_marker_recovery_and_real_attempts_are_distinct(self):
        build = self.load("retrieval")["candidate"]
        data = self.load("pages")
        vf.pages(data, build)
        for label, change in (
            ("late", lambda r: r["cut"].update(acknowledged=512)),
            ("extra", lambda r: r["resume"]["initial"].update(pages=385)),
            ("partial", lambda r: r["resume"]["initial"].update(pages=375)),
            ("republish", lambda r: r["pair1"]["initial"].update(pages=1)),
            ("retry", lambda r: r["external"]["semantic"].update(attempts=33)),
            ("mix", lambda r: r["contrast"].update(live=False)),
        ):
            with self.subTest(label=label), self.assertRaises(ValueError):
                probe = deepcopy(data)
                change(probe["runs"])
                vf.pages(probe, build)

    def test_diagnostic_needs_separate_log_and_original_miss(self):
        from run_clarification import grade_repeat, repeat_result
        data = self.load("retrieval")
        earlier = data["beforeDisplayPriority"]["dialogue"][1]
        for item in ("knownRepeat", "knownRepeatAfter"):
            sample = data[item]
            repeat_result(sample, "1m", 48)
            with self.assertRaises(ValueError):
                repeat_result(sample, "100kv4", 48)
            with self.assertRaises(ValueError):
                repeat_result(sample, "1m", 49)
            with TemporaryDirectory() as tmp:
                file = Path(tmp) / "diagnostic.log"
                line = json.dumps(dict(sample, debug="not for publication")) + "\n"
                file.write_text(line, encoding="utf-8")
                report = grade_repeat(file, "1m", 48, earlier, sample["id"])
                self.assertNotIn("debug", report)
                self.assertEqual(report["source"], earlier["sha256"])
                with self.assertRaises(ValueError):
                    grade_repeat(file, "1m", 48, dict(earlier, sha256=report["sha256"]), sample["id"])
                file.write_text(line * 2, encoding="utf-8")
                with self.assertRaises(ValueError):
                    grade_repeat(file, "1m", 48, earlier, sample["id"])

    def test_updated_quotation_must_keep_the_complete_benchmark_and_its_sources(self):
        rank = self.load("retrieval")
        prev = vf.read(self.previous, "capacity.json")
        report = self.load("literal-check")
        vf.literal_followup(report, rank, prev)
        for name, change in (
            ("version", lambda d: d.update(candidate=vf.CANDIDATE)),
            ("subset", lambda d: d["trials"].pop()),
            ("duplicate", lambda d: d["millionDiagnostic"]["sourceDigests"].__setitem__(1,d["trials"][0]["sourceDigests"][2])),
            ("measurement", lambda d: d["trials"][0]["build"].update(searchHash=vf.REVISED_SEARCH)),
            ("test set", lambda d: d["trials"][0]["assisted"].update(queryHash="e"*64)),
            ("dialogue", lambda d: d["dialogue"][0].update(tasksCreated=1)),
            ("sample", lambda d: d["entityPanel"].update(selection="0"*64)),
            ("panel-build", lambda d: d["entityPanel"].update(build=d["trials"][0]["build"])),
            ("panel-writes", lambda d: d["entityPanel"].update(actionsCreated=1)),
            ("absent", lambda d: d.update(notReplayed=[])),
            ("dialogue source", lambda d: d["dialogue"][0].update(sha256=rank["dialogue"][0]["sha256"])),
            ("interrupted", lambda d: d["interrupted"].pop()),
            ("reused", lambda d: d["interrupted"][0].update(source=d["trials"][0]["sourceDigests"][0])),
            ("partial", lambda d: d["interrupted"][0].update(partial=False)),
            ("progress", lambda d: d["interrupted"][0]["lastProgress"].update(count=1200)),
            ("retries", lambda d: d["millionDiagnostic"].update(attempts=1199)),
            ("claim", lambda d: d["millionDiagnostic"].update(passed=True)),
            ("assisted", lambda d: d["millionDiagnostic"].update(assisted=d["trials"][0]["assisted"])),
            ("http", lambda d: d["millionDiagnostic"]["http"].update(facts=100000)),
            ("corpus", lambda d: d["bodies"]["1m"].update(corpus="0"*64)),
            ("body", lambda d: d["bodies"]["1m"]["groups"]["long-tail"].pop("alsoInBody")),
            ("counts", lambda d: d["bodies"]["1m"]["groups"]["similar-entity"]["oneRecord"].update({"000": 999})),
            ("path", lambda d: d["bodies"]["1m"]["groups"]["long-tail"]["oneRecord"].update({"004": 1})),
            ("side", lambda d: d["rankChanges"]["100kv4"].pop("assisted")),
            ("seed", lambda d: d["rankChanges"]["100kv4"]["plain"]["logs"].reverse()),
            ("changed", lambda d: d["rankChanges"]["1m"]["plain"]["groups"]["paraphrase"][0].__setitem__(1, 151)),
            ("input", lambda d: d["bodies"]["100kv4"]["logs"].reverse()),
        ):
            with self.subTest(label=name), self.assertRaises(ValueError):
                copy = deepcopy(report)
                change(copy)
                vf.literal_followup(copy, rank, prev)
