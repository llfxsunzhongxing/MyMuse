import unittest

from score_matrix import audit_level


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
