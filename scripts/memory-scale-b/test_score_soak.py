"""Independent checks for the continuous-window acceptance report."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from score_soak import grade


def stamp(seconds):
    return (datetime(2026,1,1,tzinfo=timezone.utc)+timedelta(seconds=seconds)).isoformat()


def build(duration=900):
    controls={"startedAt":stamp(0),"schema":2,"revision":"a"*40,"seconds":duration,"interval":300,"bursts":duration==7200}
    rows=[controls]
    for t in range(30,duration+1,30):
        sentinels=t//600
        reads=4*t+sentinels
        counters={"ok":reads,"timeout":0,"rateLimited":0,"serverError":0}
        row={"at":stamp(t),"elapsed":t,"writes":t,"requests":reads,"readsStarted":reads,"counters":counters,
             "paused":0,"degraded":0,"sentinels":sentinels,"burstRounds":t//900 if controls["bursts"] else 0,
             "maxGapMs":900,"offlineMs":0,"backlog":0,"rss":150*2**20,"heapBytes":120*2**20,
             "externalBytes":2**20,"osFreeBytes":1024*2**20}
        rows.append(row)
    rows.append({"endedAt":stamp(duration),"seconds":duration,"terminatedCleanly":True,
        "counters":dict(counters),"trend":{"firstP95":100,"lastP95":120},
        "reconciliation":{"backlog":0,"orphan":0,"active":0},"longestBacklogMs":0,
        "maxGapMs":900,"offlineMs":0,"sentinels":sentinels,"readsStarted":reads,
        "paused":0,"degraded":0,"httpMs":{"n":reads},"visibleMs":{"n":duration},
        "legacyMigration":True,"futureHidden":True,"repairedTwice":True,"simulatedWrites":1,
        "siblingHits":0,"exactChecked":True,"unchangedPrefixChecked":True,"outsideHits":0,"retracted":True})
    return rows


class TestSoak(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.log=Path(tmp.name)/"pg.log"
        self.data=build()

    def run_score(self, data=None, seconds=900):
        self.log.write_text("\n".join(map(json.dumps,data or self.data)),encoding="utf-8")
        return grade(self.log,seconds)

    def test_measurement(self):
        self.assertTrue(self.run_score()["passed"])
        self.assertFalse(self.run_score(self.data[:-1])["passed"])
        self.assertFalse(self.run_score(seconds=7200)["passed"])
        self.assertFalse(self.run_score([*self.data[:6],*self.data[8:]])["passed"])
        with self.assertRaises(ValueError):
            self.run_score(self.data+self.data)

    def test_data_integrity_and_execution(self):
        for patch in ({"simulatedWrites":2},{"outsideHits":1},{"retracted":False},
                      {"maxGapMs":30001},{"offlineMs":500},{"sentinels":0},
                      {"trend":{"firstP95":100,"lastP95":121}},
                      {"longestBacklogMs":300000},{"visibleMs":{"n":899}},
                      {"counters":{"ok":3597,"rateLimited":0,"timeout":4,"serverError":0}}):
            with self.subTest(patch=patch):
                d=deepcopy(self.data)
                d[-1].update(patch)
                self.assertFalse(self.run_score(d)["passed"])
        self.data[8]["requests"]-=1
        self.assertFalse(self.run_score()["passed"])

    def test_stages(self):
        data=build(7200)
        self.assertTrue(self.run_score(data,7200)["passed"])
        data[0]["bursts"]=False
        self.assertFalse(self.run_score(data,7200)["passed"])
        self.assertFalse(self.run_score(build(28800),28800)["passed"])

    def test_memory_drift(self):
        for row in self.data[1:-1]:
            row["rss"]+=row["elapsed"]*2**16
        self.assertFalse(self.run_score()["gates"]["memoryNeedsNoReview"])


if __name__=="__main__":
    unittest.main()
