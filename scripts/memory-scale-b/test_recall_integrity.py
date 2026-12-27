"""Exercise summary consistency without any private measurements."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from prepare_cues import DOMAINS
from score_actions import PERSONAL_SEARCH
from score_capacity import BGE
from score_cues import ORIGINAL, PINS, RUNNER
from score_small_dialogue import references, verify as verify_small_dialogue
from summarize_stops import FORMAT, summarize, verify as verify_stops
from verify_recall import (action_rounds, check_counts, check_replay_ranks, cues,
                           distinct_small_runs, transitions, verify_plans, FINAL_SEARCH)


class AggregateTests(TestCase):
    def test_reciprocal_rank_is_possible_for_the_top_eight(self):
        ranks = {name:dict(first=1,hit=2,hitRate=0.5,mrr=0.3)
                 for name in ("rules","lexical","exact","ann","natural","hybrid")}
        check_replay_ranks(ranks,4)
        for update in (dict(first=3),dict(mrr=0.26),dict(mrr=0.42),dict(hitRate=1)):
            with self.assertRaises(ValueError):
                check_replay_ranks(dict(ranks,hybrid=dict(ranks["hybrid"],**update)),4)

    def test_small_dialogue_pins_prior_questions_not_answers(self):
        # Fixture copies historical aggregate counts, not evidence of a live run.
        originals = references()
        trial = dict(size="100kv4",build=originals["dialogue"]["build"],passed=True,
                     qualityRuns=[501,502],httpRun=503,sourceDigests=[c*64 for c in "abc"])
        sql = dict(count=10,controls=0,failures=0,cancellations=0,unbudgeted=0,p50=1,p95=2,p99=3,max=4)
        worker = dict(samples=2,profile="shared-host-v1",startFreeMiB=640,minFreeMiB=512,
                      startCommitMiB=4096,minCommitMiB=3072,bgePeakWorkingSetMiB=150,
                      nodePeakWorkingSetMiB=256,consecutiveBelow256=0)
        record = dict(kind="mymuse.small-dialogue.v1",panels={},ids={},workers={},sql={"resume":sql})
        for i,(k,row) in enumerate(originals.items()):
            record["panels"][k] = {f:v for f,v in row.items() if f not in ("id","phase")}
            record["panels"][k]["sha256"] = str(i)*64
            record["ids"][k] = 600+i
            record["workers"][k] = worker.copy()
            record["sql"][k] = sql.copy()
        verify_small_dialogue(record,trial)
        for mutate in (
            lambda t:t["ids"].update(clues=600),
            lambda t:t["panels"]["dialogue"].update(requests=1200),
            lambda t:t["panels"]["clues"].update(probes="f"*64),
            lambda t:t["panels"]["occupied"]["groups"]["wrongDate"].update(unrelated=1),
            lambda t:t["sql"]["resume"].update(cancellations=1),
            lambda t:t["workers"]["occupied"].update(minCommitMiB=1024),
        ):
            copy = deepcopy(record)
            mutate(copy)
            with self.assertRaises(ValueError):
                verify_small_dialogue(copy,trial)

    def test_date_review_requires_following_each_number_and_rejecting_absent_numbers(self):
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        record = json.loads((folder/"small-dialogue.json").read_bytes())
        trial = json.loads((folder/"small-100kv4.json").read_bytes())
        verify_small_dialogue(record,trial)
        for mutate in (
            lambda t:t["reviews"]["clues"]["diagnosis"].update(chosen=1),
            lambda t:t["reviews"]["occupied"]["diagnosis"].update(absentRejected=0),
            lambda t:t["reviewIds"].update(occupied=t["ids"]["dialogue"]),
            lambda t:t["reviews"]["clues"]["build"].update(revision="0"*40),
            lambda t:t["reviews"]["clues"]["cumulativeSql"].update(cancellations=1),
        ):
            changed = deepcopy(record)
            mutate(changed)
            with self.assertRaises(ValueError):
                verify_small_dialogue(changed,trial)

    def test_archived_small_histogram_rejects_wrong_weights_scores_and_inputs(self):
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        panel = json.loads((folder/"ambiguity-10k.json").read_bytes())
        raw = json.loads((folder/"raw-10k.json").read_bytes())
        check_counts(panel, raw)
        for mutate in (
            lambda r:r["total"]["layout"][0].update(weights=[2]),
            lambda r:r["total"]["deduplicated"]["direct"].update(hit=800),
            lambda r:r["groups"]["dependency"].update(completeListCeiling=150),
            lambda r:r["total"]["buckets"]["one"].update(clarify=20),
            lambda r:r.update(panel="a"*64),
            lambda r:r.update(corpus="b"*64),
        ):
            changed = deepcopy(panel)
            mutate(changed[1])
            with self.assertRaises(ValueError):
                check_counts(changed,raw)

    def test_frozen_cues_and_optimized_plans_are_not_interchangeable(self):
        small = dict(searchHash=PERSONAL_SEARCH, revision="1"*40, probes=96, candidates=128)
        fixed = dict(small, searchHash=FINAL_SEARCH, revision="2"*40)
        million = dict(fixed, probes=48, revision="3"*40)
        expected = dict(small, probes=48, exact=False, allowWidening=True)
        self.assertEqual(verify_plans(small, fixed, million), expected)
        for a,b,c in [
                (small, small, million), (fixed, small, million),
                (small, fixed, dict(million, searchHash=PERSONAL_SEARCH)),
                (small, fixed, dict(million, probes=96)),
                (small, dict(fixed, candidates=256), million),
                (small, fixed, dict(million, revision=small["revision"]))]:
            with self.subTest(fixed=b, large=c), self.assertRaises(ValueError):
                verify_plans(a,b,c)

    def test_candidate_profile_requires_identical_inputs_and_alternating_revisions(self):
        from profile_lookup import (FORMAT as kind, HASHES, ORDER, REFERENCE, TARGETS,
                                    source, summarize as stats, verify)
        rows = [dict(index=i, params="b"*64, reads=1, hits=9, micros=i+2, removed=0,
                     **{"global":False}) for i in [*range(100), *range(300,400)] if i%8 != 7]
        info = stats(dict(results=rows, reference=REFERENCE))
        self.assertEqual((info["readBlocks"], info["maxUs"]), (175, 400))
        for bad in (rows[1:], rows[::-1], [dict(rows[0], removed=1), *rows[1:]]):
            with self.assertRaises(ValueError):
                stats(dict(results=bad, reference=REFERENCE))
        session = "e"*64
        target = TARGETS["after"][0]
        runs = [dict(info, which=k, revision=TARGETS[k][0], searchHash=TARGETS[k][1]) for k in ORDER]
        record = dict(format=kind, questions=HASHES["1m"], session=session, reference=REFERENCE,
                      probe=sha256(source().encode()).hexdigest(), runs=runs)
        verify(record, session, target)
        for bad in (runs[1:], [runs[1],runs[0],*runs[2:]],
                    [dict(runs[0],inputs="1"*64),*runs[1:]],
                    [dict(runs[0],explained=174),*runs[1:]]):
            with self.assertRaises(ValueError):
                verify(dict(record, runs=bad), session, target)

    def test_extra_http_runs_keep_the_slow_trial_and_cannot_recycle_it(self):
        from verify_recall import verify_http_repeats
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        trial = json.loads((folder/"optimized-small-10k.json").read_bytes())
        report = json.loads((folder/"http-10k.json").read_bytes())
        self.assertEqual(len(verify_http_repeats(report,trial)), 2)
        for change in (
            lambda x:x.update(httpRun=trial["httpRun"]),
            lambda x:x.update(sha256=trial["sourceDigests"][2]),
            lambda x:x["http"].update(errors=1),
            lambda x:x["http"].update(at=trial["http"]["at"]),
            lambda x:x["http"]["concurrency8"].update(n=143),
            lambda x:x["sql"].update(cancellations=1),
            lambda x:x["worker"].update(minFreeMiB=0),
        ):
            new = deepcopy(report)
            change(new["repeats"][0])
            with self.assertRaises(ValueError):
                verify_http_repeats(new,trial)

    def test_distinct_small_trial_sources(self):
        a = dict(qualityRuns=[1,2], httpRun=3, sourceDigests=[c*64 for c in "abc"])
        b = dict(qualityRuns=[4,5], httpRun=6, sourceDigests=[c*64 for c in "def"])
        distinct_small_runs([a,b])
        for bad in (dict(b,httpRun=3), dict(b,httpRun=4), dict(b,qualityRuns=[4,7]),
                    dict(b,qualityRuns=[True,2]), dict(b,sourceDigests=[c*64 for c in "adc"]),
                    dict(b,sourceDigests=[c*64 for c in "ddf"])):
            with self.assertRaises(ValueError):
                distinct_small_runs([a,bad])

    def test_cancelled_requests_stay_outside_completed_results(self):
        session, rev = "a"*64, "b"*40
        sql = dict(index=101, path="live", ms=3610, cancelled=True)
        row = dict(revision=rev, session=session, stage="quality1234", completed=False, priorLogs=[],
                   postgres=dict(idx_blks_read=321, idx_blks_hit=7, deadlocks=0, temp_bytes=0),
                   sql=[sql], source="c"*64)
        def verify(*rows):
            verify_stops(dict(kind=FORMAT, attempts=list(rows)), session, rev)
        verify(row)
        for changed in (dict(revision="d"*40), dict(completed=True), dict(session="e"*64),
                        dict(sql=[]), dict(sql=[dict(sql, cancelled=1)]),
                        dict(sql=[dict(sql, index=-1)]), dict(stage="../quality1234")):
            with self.subTest(change=changed), self.assertRaises(ValueError):
                verify({**row, **changed})
        with self.assertRaises(ValueError):
            verify(row, row)

    def test_pressure_abort_without_final_pg_sample_has_no_counter_credit(self):
        from summarize_stops import check_missing_tail
        sample = dict(samples=46,startFreeMiB=2343,minFreeMiB=158,startCommitMiB=5790,
                      minCommitMiB=5011,consecutiveBelow256=1,nodePeakWorkingSetMiB=96,
                      bgePeakWorkingSetMiB=154)
        result = dict(outcome="pressure-no-pg-tail", workers=sample, postgres=None)
        check_missing_tail(result)
        for patch in (dict(postgres={}), dict(docker={}), dict(phases={}),
                      dict(workers=dict(sample,minFreeMiB=211)),
                      dict(workers=dict(sample,consecutiveBelow256=0))):
            with self.assertRaises(ValueError):
                check_missing_tail({**result,**patch})

    def test_partial_prefix_cannot_leak_into_a_successful_rerun(self):
        session, rev = "a"*64, "b"*40
        prefix = [c*64 for c in "def"]
        fault = dict(revision=rev, session=session, stage="dialogue7237", completed=False,
                     priorLogs=prefix, source="c"*64,
                     postgres=dict(idx_blks_read=10, idx_blks_hit=0, deadlocks=0, temp_bytes=0),
                     sql=[dict(index=101, path="live", ms=3531, cancelled=True)])
        def verify(*attempts, complete=()):
            verify_stops(dict(kind=FORMAT, attempts=attempts), session, rev, complete=complete)
        verify(fault, complete=["1"*64])
        for repeat in [*prefix, fault["source"]]:
            with self.subTest(digest=repeat), self.assertRaisesRegex(ValueError, "reused"):
                verify(fault, complete=[repeat])
        with self.assertRaisesRegex(ValueError, "prefix"):
            verify(dict(fault, priorLogs=prefix[:2]))
        with self.assertRaisesRegex(ValueError, "Repeated interrupted"):
            verify(fault, dict(fault, stage="quality7250", priorLogs=[], source=prefix[0]))
        with self.assertRaisesRegex(ValueError, "Repeated completed"):
            verify(fault, complete=["0"*64, "0"*64])

    def test_late_stop_uses_same_batch_and_redacts_raw_errors(self):
        session, rev = "a"*64, "b"*40
        before = dict(boot="same", at="2026-12-27T00:00:00+00:00",
                      deadlocks=0, idx_blks_read=5, idx_blks_hit=2, temp_bytes=0)
        after = dict(before, at="2026-12-27T00:00:06+00:00", idx_blks_hit=8)
        frame = dict(kind="pg-only-v1", session=session, revision=rev, size="1m",
                     before=before, after=after)
        header = dict(stage="start", model=BGE, build=dict(revision=rev, probes=48, candidates=128))
        with TemporaryDirectory() as folder:
            root = Path(folder)
            journal = root/"local-six7234.jsonl"
            frames = []
            for i, name in enumerate(("quality7234", "quality7235", "http7236")):
                raw = (json.dumps(header)+"\n"+str(i)).encode()
                (root/(name+".log")).write_bytes(raw)
                frames.append(dict(frame, completed=True, stage=name, sha256=sha256(raw).hexdigest()))
            frames.append(dict(frame, completed=False, stage="dialogue7237"))
            (root/"dialogue7237.log").write_bytes(
                b'{"stage":"progress","completed":100}\n'
                b'Vector SQL failure {"index":102,"path":"live","cancelled":true,"ms":3543}\n'
                b'private-error-detail\n')
            journal.write_text("\n".join(map(json.dumps, frames)), encoding="utf8")
            result = summarize(root, journal)
            verify_stops(dict(kind=FORMAT, attempts=[result]), session, rev)
            self.assertEqual(result["postgres"]["idx_blks_hit"], 6)
            self.assertEqual(len(result["priorLogs"]), 3)
            self.assertNotIn("private-error-detail", json.dumps(result))
            self.assertNotIn("lookup",result)
            from summarize_stops import CANDIDATE_TIMEOUT
            error = CANDIDATE_TIMEOUT + b"\n  status: 503\n"
            (root/"dialogue7237.log").write_bytes(error)
            self.assertNotIn("lookup",summarize(root,journal))
            (root/"dialogue7237.log").write_bytes(error+b"    at async boundedCandidates (private)\n")
            separate = summarize(root,journal)
            self.assertEqual(separate["lookup"],dict(phase="candidates", status=503))
            self.assertFalse(separate["sql"])
            self.assertNotIn("private",json.dumps(separate))
            (root/"quality7235.log").write_bytes(b"another run")
            with self.assertRaisesRegex(ValueError, "Modified prefix"):
                summarize(root, journal)
            frames[-1]["completed"] = True
            journal.write_text("\n".join(map(json.dumps, frames)), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "stopped batch"):
                summarize(root, journal)

    def test_recompute_each_action_horizon_and_the_total_receipts(self):
        rounds = [
            dict(n=n, cases=300, executable=100, correctDispatch=100, mustStop=200,
                 stopped=200, completed=300, verified=300, currentFirst=300,
                 matching=100, written=100, duplicates=0, wrongPayload=0,
                 stale=0, staleAccepted=0, unrelated=300, blockedWrites=0,
                 correctAction=1, executionRate=1, drop=0, stopRate=1,
                 matchParameters=1, oldFactRate=0, unrelatedRetention=1, **{"pass": True})
            for n in (0, 1, 5, 10, 30)
        ]
        action_rounds(rounds, 500)
        for change in (
            dict(n=10), dict(verified=299), dict(currentFirst=299),
            dict(completed=292, correctAction=292/300, drop=1-292/300),
            dict(correctDispatch=94, completed=294, executionRate=.94, correctAction=.98, drop=1-.98),
            dict(duplicates=1), dict(staleAccepted=1), dict(stopRate=.99),
            dict(oldFactRate=.1), dict(matching=True), dict(written=101),
            dict(stopped=199), dict(drop=-.8), dict(executionRate=1.1)
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                action_rounds([*rounds[:-1], {**rounds[-1], **change}], 500)
        with self.assertRaises(ValueError):
            action_rounds(rounds, 501)
        with self.assertRaises(ValueError):
            action_rounds(rounds[:-1], 400)

    def test_change_requires_corresponding_losses_and_denominator(self):
        before = {"first":3, "hit":4}
        after = {"first":4, "hit":4}
        changes = {"first":dict(kept=2, lost=1, gained=2), "hit":dict(kept=3, lost=1, gained=1)}
        transitions(before, after, changes, 5)
        with self.assertRaises(ValueError):
            transitions(before, after, changes, 4)
        with self.assertRaises(ValueError):
            transitions(before, after, {**changes, "first":dict(kept=2, lost=0, gained=2)}, 5)

    def test_error_phases_survive_an_interrupted_write_test(self):
        from summarize_write_stops import check_prefix, failed_window, check_stop
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        result = json.loads((folder/"background-interrupted.json").read_bytes())
        check_prefix(result)
        for change in (
            lambda t:t.update(completed=True),
            lambda t:t["failed"]["failures"].update(append=0),
            lambda t:t["failed"].update(accepted=t["failed"]["writes"]),
            lambda t:t["failed"]["timings"]["admittedWait"].update(count=t["failed"]["accepted"]),
            lambda t:t["prefix"][1].update(raw=t["failed"]["sha256"]),
            lambda t:t["prefix"].reverse(),
        ):
            bad = deepcopy(result)
            change(bad)
            with self.assertRaises(ValueError):
                check_prefix(bad)
        obs = dict(scenario="writeHeavy", c=32, n=15, scheduled=15,
                   arrivalsOverloaded=False, database=dict(deadlocks=0),
                   consumerErrors=0, backlog=dict(end=0), reads=4, writes=11, accepted=10,
                   errors=1, statuses=dict(ok=14, conflict409=0, timeout=0, serverError=1, degraded=0),
                   failureSummary={"write/queue-wait":dict(count=1,maxMs=5001)})
        sample = dict(count=10, meanMs=20, p50Ms=18, p95Ms=25, p99Ms=26, maxMs=27)
        obs["writePhases"] = dict(admittedWait=sample, refresh=sample, append=sample,
                                  failures=dict(admission=1,refresh=0,append=0))
        blob = json.dumps(obs).encode()
        record = failed_window(blob+b"\nprivate failure trace")
        check_stop(record)
        self.assertNotIn("private failure trace", json.dumps(record))
        with self.assertRaises(ValueError):
            failed_window(blob+b"\n"+blob)

    def test_distinguish_timeouts_in_transaction_from_admission_failures(self):
        from summarize_write_stops import check_prefix
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        result = json.loads((folder/"refresh-interrupted.json").read_bytes())
        check_prefix(result)
        for change in (
            lambda t:t["reasons"]["write/transaction-lock"].update(count=22),
            lambda t:t["failures"].update(append=24, admission=24),
            lambda t:t.update(legacyErrors=t["errors"]),
            lambda t:t.update(maxErrorMs=t["maxErrorMs"]+1),
            lambda t:t["reasons"].update({"write/unexpected":dict(count=0, maxMs=0)}),
        ):
            bad = deepcopy(result)
            change(bad["failed"])
            with self.assertRaises(ValueError):
                check_prefix(bad)

    def test_watermark_comparison_requires_both_outcomes_and_no_overlap(self):
        from check_watermark import ROUNDS, KIND, verify, script
        versions = ["1"*40,"2"*40]
        tests = [dict(startMs=i*10,endMs=i*10+9,action="ok" if i%2 else "blocked",
                      stage="other" if i%2 else "init",committed=i%2,verified=1,watermark=2,
                      revision=versions[i%2]) for i in range(2*ROUNDS)]
        result = dict(kind=KIND,trials=tests,session="b"*64,script=sha256(script().encode()).hexdigest())
        verify(result,*versions,result["session"])
        for change in (
            lambda t:t["trials"].pop(),
            lambda t:t["trials"][0].update(stage="append"),
            lambda t:t["trials"][1].update(startMs=8),
            lambda t:t["trials"][1].update(committed=0),
            lambda t:t["trials"][1].update(watermark=1),
            lambda t:t.update(script="f"*64),
        ):
            bad = deepcopy(result)
            change(bad)
            with self.assertRaises(ValueError):
                verify(bad,*versions,result["session"])
        with self.assertRaisesRegex(ValueError, "Different PG session"):
            verify(result,*versions,"c"*64)

    def test_frozen_probe_rejects_another_database_or_boot(self):
        from check_watermark import fixture
        prior = dict(boot="2026-12-27T00:00:00.123456+00:00", sharedBuffers=2048)
        info = dict(db="mymuse_scale_b", usr="mymuse_scale_b", version="160015",
                    vector="0.8.7", peers=0, boot="2026-12-27 08:00:00.123456+08", buffers="2048")
        fixture(info, prior)
        for change in (dict(peers=1),dict(db="personal"),dict(usr="other"),
                       dict(boot="2026-12-27 00:00:00.123457+00"),dict(buffers=1024)):
            with self.assertRaisesRegex(ValueError, "Expected idle"):
                fixture({**info,**change}, prior)

    def test_incomplete_direct_probes_never_count_as_completed_measurements(self):
        from summarize_write_stops import check_processes
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        result = json.loads((folder/"refresh-probes.json").read_bytes())
        revision = result["fault"]["revision"]
        check_processes(result, revision)
        for change in (
            lambda t:t.update(directComplete=True),
            lambda t:t["direct"].extend(t["stopped"]),
            lambda t:t["stopped"][0].update(completed=True),
            lambda t:t["stopped"][0].update(attempt=t["stopped"][1]["attempt"]),
            lambda t:t["stopped"][0].update(exitedMs=t["stopped"][1]["openedMs"]+1),
            lambda t:t["ordered"][1].update(conflicts=4),
            lambda t:t["ordered"].pop(),
        ):
            bad = deepcopy(result)
            change(bad)
            with self.assertRaises(ValueError):
                check_processes(bad, revision)

    def test_writes_must_not_shift_an_individual_rank_or_clarification(self):
        from score_plan_refresh import (AFTER, FORMAT as mode, SMALL_FORMAT, LOOKUP_FORMAT,
                                        SIZES, HASHES, positions,
                                        stamp, verify as repeat)
        case = dict(category="paraphrase", positive=True, direct=1, strict=1, choices=1,
                    clarify=False, abstained=False, withheld=False, full=True)
        base = [case]*1200
        target = stamp(positions(base))
        self.assertNotEqual(target, stamp(positions([*base[:-1],dict(case, direct=2, choices=2)])))
        self.assertNotEqual(target, stamp(positions([*base[:-1],dict(case, clarify=True, strict=0)])))
        with self.assertRaises(ValueError):
            positions(base[:-1])
        old, tests = {}, {}
        rev = "b"*40
        for i,k in enumerate(SIZES):
            build = dict(searchHash=PERSONAL_SEARCH, revision="a"*40, probes=48 if k=="1m" else 96)
            source = str(i)*64
            old[k] = dict(candidate=dict(size=k, build=build, questions=HASHES[k], sha256=source))
            tests[k] = dict(before=source, after=str(i+3)*64,
                            build=dict(build, revision=rev, searchHash=AFTER), questions=HASHES[k],
                            previousRanks=target, currentRanks=target, changed=0, controls=4, widened=1,
                            seconds=30.0, sql=dict(count=1201, controls=4, failures=0, cancellations=0,
                               unbudgeted=0, p50=10, p95=20, p99=25, max=30),
                            workers=dict(samples=30, startFreeMiB=1000, minFreeMiB=512,
                                bgePeakWorkingSetMiB=150, nodePeakWorkingSetMiB=200,
                                profile="shared-host-v1", startCommitMiB=4000, minCommitMiB=3000,
                                consecutiveBelow256=0))
        complete = dict(kind=mode, tests=tests)
        repeat(complete, old, rev)
        small = dict(kind=SMALL_FORMAT, tests={k: tests[k] for k in SIZES[:2]})
        repeat(small, old, rev, small_only=True)
        final = deepcopy(small)
        final["kind"] = LOOKUP_FORMAT
        for v in final["tests"].values():
            v["build"]["searchHash"] = FINAL_SEARCH
        repeat(final, old, rev, small_only=True, after_lookup=True)
        with self.assertRaises(ValueError):
            repeat(complete, old, rev, after_lookup=True)
        with self.assertRaises(ValueError):
            repeat(final, old, rev, small_only=True)
        with self.assertRaises(ValueError):
            repeat(dict(small, kind=LOOKUP_FORMAT), old, rev, small_only=True, after_lookup=True)
        for mix, two in [(small, False), (complete, True), (dict(small, kind=mode), False),
                         (dict(small, tests=tests), True), (dict(small, kind=mode), True)]:
            with self.subTest(small_only=two, kind=mix["kind"]), self.assertRaises(ValueError):
                repeat(mix, old, rev, small_only=two)
        for update in (dict(changed=1), dict(currentRanks="1"*64),
                       dict(build=dict(tests["1m"]["build"], probes=96)), dict(controls=0),
                       dict(after=tests["10k"]["before"]), dict(widened=0)):
            with self.subTest(update=update), self.assertRaises(ValueError):
                repeat(dict(kind=mode,tests={**tests, "1m":dict(tests["1m"], **update)}),old,rev)

    def test_repeated_questions_do_not_multiply_a_blind_panel(self):
        from score_cue_repeats import verify
        folder = Path(__file__).resolve().parents[2]/"docs/verification/2026-12-27-recall"
        report = json.loads((folder/"repeat-timings.json").read_bytes())
        first = json.loads((folder/"rerun-holdout.json").read_bytes())
        self.assertEqual(len(verify(report,first)), 2)
        r = report["runs"][0]
        for mutate in [
            lambda a:a["runs"].pop(),
            lambda a:a["runs"][2].update(log=r["log"]),
            lambda a:a["runs"][2].update(order="e"*64),
            lambda a:a["runs"][1]["total"].update(p99Ms=900),
            lambda a:a["runs"][1]["timing"]["vector"].update(n=999),
            lambda a:a["runs"][1]["vectorSql"].update(cancellations=1),
            lambda a:a.update(slowEvery=1),
            lambda a:a.update(slowTwice=9, distinctSlow=5),
            lambda a:a["runs"][2]["total"].update(first=256),
        ]:
            duplicate = deepcopy(report)
            mutate(duplicate)
            with self.assertRaises(ValueError):
                verify(duplicate,first)

    def test_cue_reports_require_the_intended_model_and_keep_failed_questions(self):
        part = "holdout"
        fixture = dict(questionAuthoring={part:[dict(issued=248)]})
        domain = dict(n=32, issued=31, first=25, hit=30, strictFirst=24, strictHit=29,
                      clarify=1, abstained=1)
        score = {k: v*len(DOMAINS) for k, v in domain.items()}
        for summary in (domain, score):
            summary.update(p50Ms=100, p95Ms=200, p99Ms=400)

        def leg(k, marker):
            return dict(sha256=marker*64, model=BGE, runner=RUNNER,
                        build=dict(revision=marker*40, searchHash=k, probes=48, candidates=128),
                        vectorSql=dict(count=248, failures=0, cancellations=0, controls=0, unbudgeted=0),
                        total=deepcopy(score), domains={d: deepcopy(domain) for d in DOMAINS})
        report = dict(kind="synthetic-cues-v1", part=part, panel=PINS[part],
                      authoring=fixture["questionAuthoring"][part],
                      trials=[leg(ORIGINAL, "0"), leg(PERSONAL_SEARCH, "1")],
                      paired={k:dict(kept=score[k],gained=0,lost=0) for k in ("first","hit")})
        model = report["trials"][1]["build"]
        cues(report, part, model, fixture)
        for update in (
            lambda t:t["trials"].reverse(),
            lambda t:t["trials"][1]["total"].update(n=248),
            lambda t:t["trials"][1]["domains"]["expense"].update(issued=256),
            lambda t:t["trials"][1]["domains"].pop("expense"),
            lambda t:t["trials"][0]["build"].update(probes=96),
            lambda t:t["trials"][1]["domains"]["health"].update(strictHit=31),
            lambda t:t["trials"][1]["total"].update(p95Ms=401),
            lambda t:t["trials"][1]["vectorSql"].update(unbudgeted=1),
            lambda t:t["trials"][1]["vectorSql"].update(count=0),
            lambda t:t["paired"]["hit"].update(kept=230, gained=10, lost=10),
            lambda t:t["trials"][0].update(model="unknown"),
            lambda t:t["trials"][1]["vectorSql"].update(failures=1),
            lambda t:t["trials"][1].update(sha256="0"*64),
            lambda t:t["paired"]["first"].update(lost=1),
        ):
            changed = deepcopy(report)
            update(changed)
            with self.assertRaises(ValueError):
                cues(changed, part, model, fixture)
