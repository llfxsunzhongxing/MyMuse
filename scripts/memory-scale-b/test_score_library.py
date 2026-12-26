import unittest

from score_library import fact_hash, recount


class TestKnownReplay(unittest.TestCase):
    def setUp(self):
        def fact(no,key,value,status="active"):
            return {"key":key,"value":value,"revision":no,"status":status}
        self.old=fact(1,"dock","west")
        self.fresh=fact(2,"dock","east")
        self.retired=fact(3,"key","no","retracted")
        self.other=fact(1,"time","nine")
        self.inputs={"s":{"history":[self.old,self.fresh,self.retired]},"t":{"history":[self.other]}}
        self.labels={"s":{"revision":2},"t":{"revision":1}}

    def test_all_positions_include_valid_distractors(self):
        rows=[{"id":"s","ranked":list(map(fact_hash,[self.other,self.fresh]))},
              {"id":"t","ranked":[fact_hash(self.other)]}]
        result=recount(self.inputs,self.labels,rows)
        self.assertEqual((result["facts"],result["hit"],result["first"],result["mrr"]),(2,2,1,.75))

    def test_reject_retired_or_foreign_hash_in_any_query(self):
        for bad in (fact_hash(self.old),fact_hash(self.retired),"x",fact_hash(self.other)):
            with self.assertRaises(ValueError):
                recount(self.inputs,self.labels,[{"id":"s","ranked":[]},
                        {"id":"t","ranked":[fact_hash(self.other),bad]}])
        with self.assertRaises(ValueError):
            recount(self.inputs,self.labels,[{"id":"s","ranked":[]}]*2)
