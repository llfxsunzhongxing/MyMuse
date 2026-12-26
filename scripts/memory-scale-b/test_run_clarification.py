import copy
import json
from pathlib import Path
import tempfile
import unittest

from run_clarification import BGE, ENTITY_SELECTION, DIALOGUE, GROUPS, SOURCE, SUITES, grade, single


class ScoreClarification(unittest.TestCase):
    def setUp(self):
        self.build=dict(revision="e"*40,searchHash="0"*64,pg="160015",node="24.1.0",
                        vector="0.8.7",backend="ivfflat",exact=False,allowWidening=True,
                        wakeOnCommit=True,candidates=128,probes=96)
        self.row=dict(size="100kv4",build=self.build,model=BGE,probes=SOURCE["100kv4"],p95Ms=2.0)
        self.good={**self.row,"suite":SUITES["dialogue"],"groups":{},"wrong":[],"missed":[],
                   "actionsCreated":0,"tasksCreated":0,"toolCalls":0,"rejected":24,
                   "shown":520,"requests":1236+6*80,"ordinalChecks":12,"restarted":1}
        for i,k in enumerate(GROUPS):
            row=dict.fromkeys(DIALOGUE,0)
            row["n"]=150
            if i>=6:
                row["noAnswer"]=150
            else:
                row.update(eligible=140,first=60,hidden=10,asked=80,dateReplies=50,
                           afterDate=50,idReplies=30,afterId=30)
            self.good["groups"][k]=row

    def test_dialogue_private_rows_and_independent_recount(self):
        def process(r):return single(r,"dialogue","100kv4")
        result=process(self.good)
        self.assertEqual(result["totals"]["first"],360)
        self.assertNotIn("wrong",result)
        self.assertNotIn("missed",result)
        for k,v in (("requests",0),("shown",0),("restarted",0),("toolCalls",1),("probes","a"*64)):
            with self.subTest(k=k),self.assertRaises(ValueError):process(dict(self.good,**{k:v}))
        for k,v in (("eligible",False),("first",62),("asked",79),("hiddenAlternative",11)):
            bad=copy.deepcopy(self.good)
            bad["groups"]["dependency"][k]=v
            with self.subTest(k=k),self.assertRaises(ValueError):process(bad)

    def test_progress_truncation_or_hidden_miss_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw=Path(tmp)/"source.log"
            progress=[dict(stage="progress",completed=i) for i in range(100,1200,100)]
            def read(rows):
                raw.write_text("".join(json.dumps(r)+"\n" for r in rows),encoding="utf8")
                return grade(raw,"dialogue","100kv4")
            self.assertEqual(read(progress+[self.good])["requests"],1716)
            with self.assertRaises(ValueError):read(progress[:-1]+[self.good])
            with self.assertRaises(ValueError):read(progress+[self.good,self.good])
            with self.assertRaises(ValueError):read(progress+[dict(self.good,missed=[100])])

    def test_pair_denominators_not_pooled(self):
        rows={k:dict(n=50,first=45,hit8=48,abstained=1,unrelated=1,clarification=1)
              for k in ("iso","chinese","trailing")}
        rows["wrongDate"]=dict(n=150,first=0,hit8=0,abstained=140,unrelated=10,clarification=0)
        point={**self.row,"suite":SUITES["clues"],"groups":rows,"sample":150,"requests":300}
        single(point,"clues","100kv4")
        hard=dict(point,suite=SUITES["occupied"],proof=dict(pairs=150,checked=502,
                                                         collisions=2,consumed=304))
        self.assertEqual(single(hard,"occupied","100kv4")["proof"], hard["proof"])
        with self.assertRaisesRegex(ValueError,"Mixed date"):
            single(dict(point,proof=hard["proof"]),"clues","100kv4")
        hard["proof"]["consumed"]=300
        with self.assertRaisesRegex(ValueError,"Missing occupied"):
            single(hard,"occupied","100kv4")
        rows["wrongDate"]["unrelated"]=0
        with self.assertRaises(ValueError):single(point,"clues","100kv4")

    def test_entity_diagnostic_cannot_replace_a_full_dialogue(self):
        panel = copy.deepcopy(self.good)
        panel.update(suite=SUITES["entity"], selection=ENTITY_SELECTION,
                     size="1m", probes=SOURCE["1m"])
        panel["build"]["probes"] = 48
        for name, bucket in panel["groups"].items():
            if name == "similar-entity":
                continue
            bucket.update(n=25)
            if bucket["noAnswer"]:
                bucket["noAnswer"] = 25
            else:
                bucket.update(eligible=20, first=10, hidden=5, asked=10, dateReplies=6,
                              afterDate=6, idReplies=4, afterId=4)
        panel["requests"] = 325 + 36 + 80 + 5 * 10
        result = single(panel, "entity", "1m")
        self.assertEqual(result["totals"]["n"], 325)
        self.assertEqual(result["totals"]["noAnswer"], 50)
        with self.assertRaises(ValueError):
            single(panel, "dialogue", "1m")
        with self.assertRaises(ValueError):
            single(dict(panel, selection="0"*64), "entity", "1m")
        with self.assertRaises(ValueError):
            single(dict(panel, suite=SUITES["dialogue"]), "dialogue", "1m")
        with self.assertRaises(ValueError):
            single(dict(panel, requests=panel["requests"] - 1), "entity", "1m")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "panel.log"
            rows = [dict(stage="progress", completed=i) for i in (100, 200, 300)] + [panel]
            path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf8")
            self.assertEqual(grade(path, "entity", "1m")["selection"], ENTITY_SELECTION)
            path.write_text("".join(json.dumps(r) + "\n" for r in rows[1:]), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "Incomplete progress"):
                grade(path, "entity", "1m")
        panel["groups"]["similar-entity"]["n"] = 25
        with self.assertRaises(ValueError):
            single(panel, "entity", "1m")
