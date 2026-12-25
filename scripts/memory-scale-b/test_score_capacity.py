from copy import deepcopy
import unittest
from score_capacity import BGE, COUNTS, GROUPS, grade


def fixture():
    build = dict(revision="a"*40, searchHash="b"*64, node="24.1.0",pg="160014",vector="0.8.7",
                 backend="ivfflat",probes=96,exact=False,allowWidening=True,candidates=128,wakeOnCommit=True)
    start = dict(size="100k",n=1200,stage="start",mode="hybrid",build=build,model=BGE,sha="c"*64)
    groups = {}
    for i, key in enumerate(GROUPS):
        n=150 if i<6 else 0
        group={k:0 for k in COUNTS}
        group.update(n=150,common=1455,denominator=1500,answerable=n,hit=n,
                     first=n,completeEvidence=n,exactComplete=n,exact=n,mrr=n,negative=150-n,empty=150-n)
        groups[key]=group
    total={k:sum(row[k] for row in groups.values()) for k in (*COUNTS,"mrr")}
    end=dict(size="100k",n=1200,stage="end",method="halfvec-f64-cosine/round12/fact-max/revision-desc",
             model=BGE,queryHash="c"*64,index="ivfflat",probes="96",candidates="128",
             suite="scoped",unique=985,directChecks=900,widened=0,seconds=99,
             total=total,groups=groups,recall=.97,loss=0,evidence=dict(checked=900,labels=1200,
             distinctKeys=840,missingOrStale=0,dayCandidates=150,wrongDay=0,excludedAlternatives=0,complete=900))
    raw=[start,end]
    aided=deepcopy(raw)
    aided[0]["sha"]=aided[-1]["queryHash"]="d"*64
    aided[-1]["suite"]="scoped-assisted"
    elapsed=lambda n,p95:dict(n=n,p50=10,p95=p95,max=4000)
    live=[dict(stage="open",size="100k",count=100000,suite="scoped",samples=192,sha256=start["sha"],
               at="2026-12-25T10:19:00Z",appMs=55),
          dict(stage="ready",inventory=dict(facts=100000,chunks=140000,bytes="12345",model=BGE),
               build=deepcopy(build),prepareMs=1700),
          dict(stage="cold",coldMs=405,indexes=["memory_bounded_ivf"]),
          dict(stage="http",concurrency=1,ms=elapsed(192,300)),
          dict(stage="http",concurrency=8,ms=elapsed(192,1200)),
          dict(stage="end",size="100k",issued=520,errors=0,degraded=0,paused=38,
               maxCandidates=154,peak=37123,crossScope=0,outstanding=0,stale=0,seconds=66.2,
               visible=elapsed(25,2000),accepted=elapsed(25,32))]
    return raw,aided,live


class CapacityChecks(unittest.TestCase):
    def test_boundary_and_sanitization(self):
        raw,aided,live=fixture()
        raw[1]["groups"]["dependency"]["diagnostic"]="private"
        score=grade(raw,aided,live)
        self.assertTrue(score["passed"])
        self.assertNotIn("private",str(score))
        self.assertEqual(score["plain"]["overall"]["mrr"],1)
        self.assertIsNone(score["plain"]["groups"]["no-answer"]["mrr"])

    def test_mixing_releases_or_sets_cannot_pass(self):
        for field,value in (("revision","c"*40),("searchHash","e"*64),("exact",True),("probes",48),("wakeOnCommit",False)):
            raw,aided,live=fixture()
            live[1]["build"][field]=value
            with self.assertRaises(ValueError):
                grade(raw,aided,live)
        raw,aided,live=fixture()
        aided[-1]["queryHash"]=aided[0]["sha"]=raw[0]["sha"]
        with self.assertRaises(ValueError):
            grade(raw,aided,live)

    def test_drops_and_insufficient_samples(self):
        raw,aided,live=fixture()
        for broken in (live[:-1],live+live[-1:],live[:3]+live[4:]):
            with self.assertRaises(ValueError):
                grade(raw,aided,broken)
        for v in (1,23):
            live[-1]["accepted"]["n"]=live[-1]["visible"]["n"]=v
            with self.assertRaises(ValueError):
                grade(raw,aided,live)

    def test_conservation_and_rates_are_recomputed(self):
        for key in ("common","answerable","hit","forbidden","mrr"):
            raw,aided,live=fixture()
            raw[-1]["total"][key]+=1
            with self.assertRaises(ValueError):
                grade(raw,aided,live)
        raw,aided,live=fixture()
        end=aided[-1]
        end["total"]["common"]-=1
        end["groups"]["dependency"]["common"]-=1
        end["recall"]=end["total"]["common"]/12000
        self.assertFalse(grade(raw,aided,live)["passed"])

    def test_limits_do_not_round_or_mask_faults(self):
        for key in ("errors","degraded","crossScope","outstanding","stale"):
            raw,aided,live=fixture()
            live[-1][key]=1
            self.assertFalse(grade(raw,aided,live)["passed"])
        raw,aided,live=fixture()
        live[4]["ms"]["p95"]+=.01
        self.assertFalse(grade(raw,aided,live)["passed"])
        raw,aided,live=fixture()
        raw[-1]["evidence"]["wrongDay"]=1
        self.assertFalse(grade(raw,aided,live)["passed"])


if __name__=="__main__":
    unittest.main()
