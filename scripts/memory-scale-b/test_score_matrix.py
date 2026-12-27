from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import unittest
from uuid import UUID

from run_matrix import CONFIG, CELLS, WRITE_PAIR, combine, compare_writes, process_plan, storage_environment

from score_matrix import audit_level, POSITIONS


def cell():
    d=dict(concurrency=8,startedAt="2026-12-25T00:00:00Z",finishedAt="2026-12-25T00:05:00Z",
           durationMs=300000,sampledMs=300000,scheduled=3000,requests=3000,reads=2400,
           writes=600,taskAccepted=100,taskAttempts=200,factsAccepted=400,arrivalOverflow=False,
           freeBefore=30,freeAfter=29,consumerErrors=0,maxGapMs=30001,backlog={"end":0},
           database=dict(deadlocks=0),resources=dict(samples=10,history=[{}]*10),
           assertions=dict(leaks=0,staleAdopted=0,lostUpdates=0,scopedMismatch=0,duplicateExternalWrites=None),
           execution=None,statuses=dict(ok=2900,conflict409=100,timeout=0,serverError=0,degraded=0))
    for field,count in [("plannedToFinish","requests"),("readLatency","reads"),("writeLatency","writes")]:
        d[field]=dict(count=d[count],p50Ms=8,p95Ms=15,maxMs=45)
    return d


class MatrixTests(unittest.TestCase):
    def test_process_plan_pairs_three_direct_and_three_coordinated_runs(self):
        jobs = process_plan(Path("results"), 8100)
        self.assertEqual([p.stem for p,_ in jobs], [
            "bg-fault8100", "bg-direct8101", "bg-direct8102", "bg-direct8103",
            "bg-parallel8104", "bg-parallel8105", "bg-parallel8106"])
        self.assertIn("probe-writer-timeout.ts", jobs[0][1][-1])
        self.assertTrue(all(args == jobs[1][1] for _,args in jobs[1:4]))
        self.assertTrue(all(args == jobs[1][1]+["--ordered"] for _,args in jobs[4:]))
        with self.assertRaises(ValueError):
            process_plan(Path("results"),9995)

    def test_storage_probes_do_not_require_an_unstarted_live_worker(self):
        live = dict(MYMUSE_RETRIEVAL_BACKEND="pgvector", MYMUSE_PG_BOUNDED="on",
                    DATABASE_URL="isolated", MYMUSE_BENCH_REVISION="pinned")
        child = storage_environment(live)
        self.assertEqual(child, dict(MYMUSE_RETRIEVAL_BACKEND="lexical",
                                     DATABASE_URL="isolated", MYMUSE_BENCH_REVISION="pinned"))
        self.assertEqual(live["MYMUSE_RETRIEVAL_BACKEND"], "pgvector")
        self.assertEqual(live["MYMUSE_PG_BOUNDED"], "on")

    def test_pacing_has_no_free_request(self):
        t=cell()
        audit_level("hotspot",8,t,300000,10,30000,True)
        t["requests"]+=1
        t["scheduled"]+=1
        with self.assertRaisesRegex(ValueError,"arrival count"):
            audit_level("hotspot",8,t,300000,10,30000,True)

    def test_rejects_disappearing_writes_or_denominators(self):
        for name in ("factsAccepted","taskAccepted","writes","reads","scheduled","requests"):
            t=cell()
            t[name]-=1
            with self.subTest(name=name),self.assertRaises(ValueError):
                audit_level("hotspot",8,t,300000,10,30000,True)

    def test_unexercised_controls_get_no_credit(self):
        for name,reason in [("multiTenant","receipt"),("longText","text")]:
            t=cell()
            t["assertions"]["byPosition"]={}
            with self.subTest(name=name),self.assertRaisesRegex(ValueError,reason):
                audit_level(name,8,t,300000,10,30000,True)
        for signal in ("leaks","staleAdopted","lostUpdates","scopedMismatch"):
            t=cell()
            t["assertions"][signal]=1
            with self.subTest(name=signal),self.assertRaisesRegex(ValueError,"Safety"):
                audit_level("dailyMixed",8,t,300000,10,30000,True)

    def test_fails_on_sampling_holes_deadlocks_and_backlog(self):
        for key,value in [("maxGapMs",99999),("database",{"deadlocks":1}),("backlog",{"end":2})]:
            t=cell()
            t[key]=value
            with self.subTest(name=key),self.assertRaises(ValueError):
                audit_level("hotspot",8,t,300000,10,30000,True)


def child(index):
    scenario, level = CELLS[index]
    at = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=index * 430)
    scopes = 4 if scenario == "multiTenant" else 1
    rows = dict(scopes=scopes, reconcileOk=True,
                reconcile=[dict(ok=True, expected=5, actual=5)]*scopes)
    for block, duration in (("warmups",120),("levels",300)):
        t = cell()
        t.update(concurrency=level, durationMs=duration*1000, sampledMs=duration*1000,
                 startedAt=at.isoformat(), maxGapMs=10000, retries409=10, pausedReads=1,
                 lateReads=0, lateWrites=0, staleRejected=0)
        at += timedelta(seconds=duration)
        t["finishedAt"] = at.isoformat()
        t["resources"] = dict(samples=duration//10,
                              history=[{"atMs":s*1000} for s in range(10,duration+1,10)])
        if scenario == "multiTenant":
            t["execution"] = dict(dispatches=4, scopeChangesRejected=4, retries=4, duplicates=0)
            t["assertions"]["duplicateExternalWrites"] = 0
        if scenario == "longText":
            t["assertions"].update(longTextHits=5,longTextQueries=5,
                                   byPosition={p:dict(hits=1,n=1) for p in POSITIONS})
        rows[block] = [t]
    return dict(results={scenario:rows}, revision="a"*40, runId=f"load-{UUID(int=index+1)}-",
                plan="smoke",ann="mock",elapsedMs=420000,
                environment={"storage":"postgresql:isolated-pgvector"},
                config=dict(CONFIG,scenarios=[scenario], concurrencyLevels=[level]))


class ChildReports(unittest.TestCase):
    def setUp(self):
        self.parts = [json.dumps(child(i)).encode() for i in range(len(CELLS))]

    def test_separate_processes_retain_all_warmups_but_score_only_measurements(self):
        report = combine(self.parts)
        self.assertTrue(report["pass"])
        self.assertEqual(len(report["warmups"]),30)
        self.assertEqual(len(report["cells"]),30)
        self.assertEqual(len({s["sha256"] for s in report["sources"]}),30)
        self.assertEqual(report["totals"]["requests"],90000)
        self.assertEqual(report["betweenCellsMs"],[10000]*29)
        with self.assertRaisesRegex(ValueError,"Incomplete"):
            combine(self.parts[:-1])
        with self.assertRaisesRegex(ValueError,"Wrong cell"):
            combine(self.parts[::-1])

    def test_drain_tick_is_outside_latency_window_and_cannot_replace_work_samples(self):
        r = child(0)
        t = r["results"]["readHeavy"]["levels"][0]
        t["finishedAt"] = (datetime.fromisoformat(t["finishedAt"]) +
                           timedelta(milliseconds=218)).isoformat()
        r["elapsedMs"] += 218
        t["sampledMs"] += 12
        history = t["resources"]["history"]
        history[-1]["atMs"] += 37
        report = combine([json.dumps(r).encode(), *self.parts[1:]])
        self.assertEqual(report["cells"][0]["sampledMs"], 300012)
        history[-1]["atMs"] += 500
        with self.assertRaisesRegex(ValueError, "outside process"):
            combine([json.dumps(r).encode(), *self.parts[1:]])
        history[-1]["atMs"] = 300037
        history.pop(10)
        t["resources"]["samples"] -= 1
        with self.assertRaisesRegex(ValueError, "during measured work"):
            combine([json.dumps(r).encode(), *self.parts[1:]])

    def test_rejects_mixed_or_tampered_cells(self):
        for reason in ("revision","run","host","sampling","overlap","duration","speed","setup","warmup"):
            r=child(1)
            block=r["results"]["readHeavy"]
            if reason=="revision": r["revision"]="b"*40
            if reason=="host": r["environment"]["node"]="alternate"
            if reason=="run": r["runId"]=child(0)["runId"]
            if reason=="sampling": block["levels"][0]["resources"]["history"][5]["atMs"]=10
            if reason=="overlap":
                for part in ("levels","warmups"):
                    for attr in ("startedAt","finishedAt"):
                        block[part][0][attr]=child(0)["results"]["readHeavy"][part][0][attr]
            if reason=="duration": block["levels"][0]["sampledMs"]=299000
            if reason=="speed": r["elapsedMs"]=400000
            if reason=="setup": r["config"]["consumerWorkers"]=2
            if reason=="warmup": block["warmups"][0]["assertions"]["leaks"]=1
            with self.subTest(reason=reason),self.assertRaises(ValueError):
                combine([self.parts[0],json.dumps(r).encode(),*self.parts[2:]])

    def test_queue_comparison_is_separate_and_retains_all_rejections(self):
        parts = []
        for i, (count, queued) in enumerate(WRITE_PAIR):
            r = child(i + 10)
            r["config"]["concurrencyLevels"] = [count]
            if queued:
                r["config"]["coordination"] = "scope-before-refresh"
            for name in ("warmups","levels"):
                level = r["results"]["writeHeavy"][name][0]
                level.update(concurrency=count, taskAccepted=0, taskAttempts=0, factsAccepted=500,
                             writePhases={}, failureSummary={})
            parts.append(json.dumps(r).encode())
        from verify_followup import write_pair
        result = compare_writes(parts)
        write_pair(result)
        with self.assertRaisesRegex(ValueError, "Wrong cell"):
            compare_writes(parts, background=True)
        changed = []
        for item in parts:
            block = json.loads(item)
            if "coordination" in block["config"]:
                block["config"]["coordination"] = "scope-transaction-before-refresh"
            changed.append(json.dumps(block).encode())
        tx = compare_writes(changed, background=True)
        write_pair(tx, background=True)
        focused = compare_writes(changed[2:], background=True, only_32=True)
        write_pair(focused, background=True, only_32=True)
        self.assertEqual([c["concurrency"] for c in focused["cells"]], [32,32])
        self.assertEqual(focused["kind"], "write-background-32-comparison")
        with self.assertRaisesRegex(ValueError, "Incomplete write comparison"):
            compare_writes(changed[2:], background=True)
        with self.assertRaisesRegex(ValueError, "Wrong write setup"):
            write_pair(focused, background=True)
        with self.assertRaisesRegex(ValueError, "Wrong write setup"):
            write_pair(tx, background=True, only_32=True)
        with self.assertRaisesRegex(ValueError, "Only for transactional"):
            compare_writes(parts[2:], only_32=True)
        with self.assertRaisesRegex(ValueError, "Wrong cell"):
            compare_writes(changed[:2], background=True, only_32=True)
        with self.assertRaisesRegex(ValueError, "Wrong cell"):
            compare_writes(changed)
        with self.assertRaisesRegex(ValueError, "Wrong write setup"):
            write_pair(tx)
        with self.assertRaisesRegex(ValueError, "Wrong cell"):
            compare_writes([changed[0], parts[1], *changed[2:]], background=True)
        with self.assertRaisesRegex(ValueError, "accepted write rate"):
            bad = json.loads(json.dumps(result))
            bad["cells"][1]["acceptedPerSecond"] = 600/300
            write_pair(bad)
        self.assertEqual([r["acceptedPerSecond"] for r in result["cells"]], [500/300]*4)
        self.assertEqual([r["statuses"]["conflict409"] for r in result["cells"]], [100]*4)
        with self.assertRaisesRegex(ValueError, "Wrong cell"):
            compare_writes([parts[1],parts[0],*parts[2:]])
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            compare_writes(parts[:-1])
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            combine(parts)
