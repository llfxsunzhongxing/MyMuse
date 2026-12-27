from unittest import TestCase

from audit_raw_ambiguity import band, constraint, deterministic_limits, first_occurrence, layout_summary, signatures
from score_hot_writes import phases, pressure, process_trial, timings, warmup_failure
from score_process_pair import verify as verify_process_pair
import json


class AmbiguityTests(TestCase):
    def test_fixed_list_upper_limit_considers_every_dependency_key(self):
        rows = [dict(answerable=True, query="同一问题" if i < 10 else "另一问题", owner="owner",
                     agentId="agent", validAt="then", knownAt="now",
                     allowedVersions=[dict(key=str(i),id="1"), dict(key="up-"+str(i),id="2")])
                for i in range(11)]
        limit = deterministic_limits(rows)
        self.assertEqual(limit["promptSizes"], {"10":1,"1":1})
        self.assertEqual(limit["fixedListCeiling"], dict(first=2, hit=9))
        self.assertEqual(limit["completeListCeiling"], 5)
        rows[0]["allowedVersions"][1]["key"] = "up-7"
        with self.assertRaises(ValueError):
            deterministic_limits(rows)

    def test_repeated_targets_count_once_in_deduplicated_view_and_kept_in_raw(self):
        q = dict(answerable=True, query="本轮哪个预约？", owner="a", agentId="b",
                 validAt="then", knownAt="current", allowedVersions=[dict(key="k", id="1")])
        rows = [q, q, dict(q,allowedVersions=[dict(key="other",id="1")]),
                dict(q,knownAt="yesterday"), dict(q,agentId="other")]
        limit = deterministic_limits(rows)
        self.assertEqual((limit["distinctPrompts"],limit["distinctTargets"]), (3,4))
        self.assertEqual(limit["promptsWithDifferentTargets"], 1)
        self.assertEqual(limit["fixedListCeiling"], dict(first=4,hit=5))
        ranks = [dict(direct=n, strict=n, choices=n, full=bool(n), clarify=False)
                 for n in (0,1,2,0,1)]
        result = first_occurrence(rows, ranks, range(len(rows)))
        self.assertEqual((result["n"],result["changedRepeats"]), (4,1))
        self.assertEqual(result["direct"], dict(first=1,hit=2))
        for weights in ([1,2],[0],[True],[],[1.5]):
            with self.assertRaises(ValueError):
                layout_summary([dict(arity=2,weights=weights,copies=1)])

    def test_uses_only_the_prompt_not_the_label(self):
        q = dict(category="long-tail", query="出发地点另行通知……最后是什么？")
        q["allowedVersions"] = [dict(key="must not narrow the prompt")]
        self.assertEqual(constraint(q), ("opening", "出发地点另行通知"))
        row = dict(topic="培训", validFrom="2026-03-09T00:00:00Z",
                   businessId="ZZ-2025-00001", depends=[], value="出发地点另行通知，票价按实际结算。")
        keys = set(signatures(row, {8, 36}))
        self.assertIn(constraint(q), keys)
        self.assertIn(("day","2026-03-09","培训"), keys)
        self.assertNotIn(("depends","培训"),keys)
        self.assertNotIn(("day","2026-03-09","培训班"), keys)
        self.assertNotIn(("opening",row["value"]),keys)
        self.assertNotIn(("namedId","ZZ-2025-00001","团建"),keys)
        self.assertEqual([band(n) for n in (1,2,8,9)], ["one","twoToEight","twoToEight","overEight"])
        for bad in (0, -1, True):
            with self.assertRaises(ValueError):
                band(bad)


class WritesTests(TestCase):
    def test_one_client_cannot_count_a_late_queue_release_as_a_commit(self):
        report = dict(revision="a"*40, concurrency=32,kind="queue-wait-injection",
                      recoveredRevision=2, events=3,outbox=3,parallelMs=70,wrong=0,abandoned=0,
                      failures={"write/queue-wait":dict(count=31,maxMs=5033)})
        self.assertEqual(pressure(json.dumps(report).encode())["events"],3)
        for diff in [dict(wrong=1),dict(abandoned=1),dict(physical=1,events=4),
                     dict(failures={"write/queue-wait":dict(count=30,maxMs=5099)})]:
            with self.assertRaises(ValueError):
                pressure(json.dumps({**report,**diff}).encode())

    def test_backlog_recovery_is_not_a_passing_load_result(self):
        from score_hot_writes import recovery
        stats = dict(success=16, slow=0, freeMiBMin=1337, loopDelayMaxMs=6,
                     peakMs=dict(precheck=1,checkoutAndBegin=1,insert=2,
                                 projectionAndOutbox=5,commitAndNotify=8))
        header = dict(scenario="writeHeavy", c=8, n=43,
                      statuses=dict(ok=36,conflict409=7,timeout=0,serverError=0,degraded=0),
                      errors=0,consumerErrors=0,database=dict(deadlocks=0),failureSummary={},
                      writePhases=dict(appendStats=stats))
        log = json.dumps(header).encode()+b"\nError: Measurement failed in writeHeavy at concurrency 8\n"
        current = dict(total=28,pending=4,errors=0,attempts=1,keys=3)
        fixed = dict(kind="aborted-load-recovery",revision="a"*40,total=28,watermark=28,after=0,
                     pending=4,before=24,repeat=0,verifiedKeys=5,reconciled=True,elapsedMs=21)
        def parse(**edit):
            return recovery([log,json.dumps(current).encode(),json.dumps({**fixed,**edit}).encode()])
        result = parse()
        self.assertFalse(result["completed"])
        self.assertTrue(result["repair"]["reconciled"])
        for mutation in (dict(reconciled=False),dict(watermark=27),dict(pending=3),dict(repeat=1)):
            with self.assertRaises(ValueError):
                parse(**mutation)

    def test_process_reports_require_correct_acks_and_a_real_stall(self):
        item = dict(kind="independent-writers-v1", workers=4, lanes=8, samples=16, total=512,
                    elapsedMs=8000, revision="1"*40, conflicts=3, initialRejected=3, peakAttempts=2,
                    consumers=[200,312], watermark=512, replayed=0, verifiedKeys=32, invalidAcks=0)
        def parse(**diff):
            return process_trial(json.dumps({**item,**diff}).encode())
        self.assertFalse(parse()["ordered"])
        stall=dict(independentMs=23,waitedMs=5000,expiredCalls=0,recovered=1,n=2,bad=0,
                   repair=dict(callers=8, completedOnce=1, preservedEdit=1, replayed=0),
                   pool=dict(waitMs=250,abandoned=0,reacquired=5))
        trials = [parse(ordered=False, conflicts=1234, elapsedMs=8000+i) for i in range(3)]
        item.update(ordered=True,pressure=stall)
        self.assertTrue(parse()["ordered"])
        trials.extend(parse(elapsedMs=8000+i) for i in range(3))
        fault = dict(kind="queue-wait-injection", concurrency=32, abandoned=0, wrong=0,
                     recoveredRevision=2, events=3, outbox=3, parallelMs=123, revision="1"*40,
                     failures={"write/queue-wait":dict(count=31,maxMs=5001)})
        paired = dict(kind="background-admission-v1",fault=pressure(json.dumps(fault).encode()),
                      trials=trials)
        verify_process_pair(paired, "1"*40)
        for bad in (trials[:5], [trials[1],*trials[1:]], [dict(trials[0],elapsedMs=8888),*trials[1:]],
                    [parse(ordered=False,debug="private"), *trials[1:]]):
            with self.assertRaises(ValueError):
                verify_process_pair(dict(paired,trials=bad), "1"*40)
        with self.assertRaises(ValueError):
            verify_process_pair(paired, "2"*40)
        for mutation in (dict(conflicts=4), dict(watermark=511), dict(verifiedKeys=31),
                         dict(consumers=[512,0]), dict(replayed=1),dict(invalidAcks=1),
                         dict(pressure={**stall,"repair":{**stall["repair"],"preservedEdit":0}}),
                         dict(pressure={**stall,"pool":dict(waitMs=251,abandoned=1,reacquired=5)}),
                         dict(pressure={**stall,"pool":dict(waitMs=251,abandoned=0,reacquired=4)}),
                         dict(pressure={**stall,"expiredCalls":1}), dict(pressure={**stall,"waitedMs":4})):
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                parse(**mutation)
        with self.assertRaises(ValueError):
            warmup_failure(b'{"stage":"end"}')

    def test_mixed_measurement_and_incomplete_retries(self):
        base = dict(count=1,meanMs=2,p50Ms=1,p95Ms=2,p99Ms=3,maxMs=4)
        with self.assertRaises(ValueError):
            timings({**base,"maxMs":1},1)
        with self.assertRaises(ValueError):
            timings({**base,"meanMs":float("nan")},1)
        measure = dict(writes=1,reads=1,factsAccepted=1,retries409=1,
                       statuses=dict(ok=2,conflict409=0,serverError=0,timeout=0,degraded=0),
                       failureSummary={},consumerErrors=0,taskAttempts=0,
                       assertions={"lostUpdates":0},backlog={"end":0},writeLatency=base)
        two = {**base,"count":2}
        t = measure["writePhases"] = dict(failures=dict(admission=0,refresh=0,append=0),
                                            admittedWait={"count":0}, refresh=two, append=two)
        phases(measure,False)
        with self.assertRaises(ValueError):
            phases(measure,True)
        t["append"]=base
        with self.assertRaises(ValueError):
            phases(measure,False)
