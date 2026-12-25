import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import unquote, urlsplit

from run_window import environment, plan, preceding, run_number


class Windows(unittest.TestCase):
    def test_a_segment_is_never_a_named_soak(self):
        self.assertEqual(plan("stable",None),(28800,240))
        self.assertEqual(plan("day",None),(86400,240))
        self.assertEqual(plan("segment",180),(180,45))
        for phase,n in [("day",14400),("stable",3600),("segment",86400),("segment",119)]:
            with self.assertRaises(ValueError):
                plan(phase,n)

    def test_only_a_single_verified_predecessor_is_eligible(self):
        with TemporaryDirectory() as d, patch("run_window.grade") as audit:
            root=Path(d)
            with self.assertRaises(ValueError):
                preceding(root,"day",None)
            with self.assertRaises(ValueError):
                preceding(root,"day","400,401")
            for ok,n in [(True,14400),(False,28800),(True,86400)]:
                audit.return_value={"passed":ok,"configuredSeconds":n}
                with self.assertRaises(ValueError):
                    preceding(root,"day",601)
            audit.return_value={"passed":True,"configuredSeconds":28800,"build":"a","logSha256":"b"}
            preceding(root,"day",601)
            path=root/"window601.json"
            path.write_text(json.dumps({"phase":"segment","revision":"a"}))
            with self.assertRaises(ValueError):
                preceding(root,"day",601)
            path.write_text(json.dumps({"phase":"stable","revision":"a"}))
            for status in (1,0):
                (root/"soak601.json").write_text(json.dumps({"clientExit":status,"passed":True,"logSha256":"b"}))
                if status:
                    with self.assertRaises(ValueError):
                        preceding(root,"day",601)
                else:
                    preceding(root,"day",601)

    def test_only_loopback_and_synthetic_scope(self):
        for n in (2,310,399,10000,"0400","400;ls","400/../daily","４５０"):
            with self.assertRaises(ValueError):
                run_number(n)
        with TemporaryDirectory() as d,patch.dict(os.environ,{
             "MYMUSE_MEMORY_API_KEY":"fake","DEEPSEEK_API_KEY":"fake","DATABASE_URL":"internal",
             "PGPORT":"wrong","MYMUSE_PG_WAKE_ON_COMMIT":"true","GOOGLE_TOKEN":"fake"}):
            root=Path(d)
            (root/"tmp").mkdir()
            (root/"tmp"/"pg-password.txt").write_text("tmp$?a#/b@c")
            data=environment(root,root,490,"0"*40,86400,180)
            dest=urlsplit(data.pop("MYMUSE_TEST_PG"))
            self.assertEqual(unquote(dest.password),"tmp$?a#/b@c")
            self.assertEqual((dest.hostname,dest.port,dest.path),("127.0.0.1",25489,"/mymuse_vector490"))
            self.assertFalse(set(data).intersection({"PGPORT","MYMUSE_PG_WAKE_ON_COMMIT","DATABASE_URL","GOOGLE_TOKEN","DEEPSEEK_API_KEY","MYMUSE_MEMORY_API_KEY"}))
            self.assertEqual(data["MYMUSE_BENCH_INTERVAL_MS"],"300")
            self.assertEqual(data["MYMUSE_SOAK_SECONDS"],"86400")


if __name__=="__main__":
    unittest.main()
