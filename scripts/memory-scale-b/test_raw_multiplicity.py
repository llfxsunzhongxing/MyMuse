from unittest import TestCase

from audit_raw_ambiguity import band, constraint, signatures
from score_hot_writes import phases, pressure, timings
import json


class AmbiguityTests(TestCase):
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
