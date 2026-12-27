from pathlib import Path
import json
from tempfile import TemporaryDirectory
from unittest import TestCase
from urllib.parse import urlsplit

from run_capacity import BGE, make_env, preflight


class Triplets(TestCase):
    def test_only_isolated_bounded_profiles(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"tmp").mkdir()
            (root/"tmp"/"pg-password.txt").write_text("x:y#z@?")
            env=make_env(root,root,777,"c"*40,"1m",48,True)
            url=urlsplit(env["MYMUSE_CAPACITY_PG"])
            self.assertEqual((url.hostname,url.port,url.path),("127.0.0.1",25489,"/mymuse_capacity1m"))
            self.assertNotIn("MYMUSE_TEST_PG",env)
            self.assertNotIn("MYMUSE_MEMORY_API_KEY",env)
            self.assertEqual(env["MYMUSE_PG_WAKE_ON_COMMIT"],"true")
            self.assertEqual(env["MYMUSE_PG_PROBES"],"48")
            for size,count in [("1m",0),("10k",True),("../db",96),("100k?role=x",96)]:
                with self.assertRaises(ValueError):
                    make_env(root,root,777,"c"*40,size,count,True)

    def test_no_partial_wrong_or_overwritten_reference(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            def prepare():
                return preflight(root,"100kv4",640,586,False,"a"*40,96,True,582)
            def save(number,assisted,n=1200):
                data=dict(scale="100kv4",samples=n,model=BGE,assisted=assisted,scoped=True)
                (root/f"oracle{number}.json").write_text(json.dumps(data))
            save(582,False)
            save(583,False)
            with self.assertRaises(ValueError):
                prepare()
            save(583,True,96)
            with self.assertRaises(ValueError):
                prepare()
            save(583,True)
            self.assertEqual(prepare()[2].name,"http586.log")
            for name in ["accept586.json","quality640.log","quality641.log","http586.log"]:
                (root/name).touch()
                with self.assertRaises(ValueError):
                    prepare()
                (root/name).unlink()


    def test_shared_worker_evidence_checked_before_any_launch(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)

            def prepare(size="10k", live=703, probes=96, wake=True, repeat=False):
                return preflight(root,size,701,live,repeat,"a"*40,probes,wake,532,shared=True)

            for i in range(2):
                ref = dict(scale="10k", samples=1200, model=BGE, assisted=bool(i), scoped=True)
                (root/f"oracle{532+i}.json").write_text(json.dumps(ref))
            self.assertEqual(prepare()[2], root/"http703.log")
            for args in (dict(size="1m"),dict(live=702),dict(probes=48),dict(wake=False)):
                with self.assertRaisesRegex(ValueError, "fixed small"):
                    prepare(**args)
            for stem in ("quality701","quality702","http703"):
                marker = root/f"{stem}.memory.json"
                marker.touch()
                with self.assertRaisesRegex(ValueError, "observations"):
                    prepare()
                marker.unlink()
            with self.assertRaises(FileNotFoundError):
                prepare(repeat=True)


class Replicas(TestCase):
    def test_two_complete_matching_measurements_are_required(self):
        from run_replicas import summarize
        rev="d"*40
        def child(n):
            return [dict(replica=n,stage=k,**columns) for k,columns in [
                ("open",dict(sha256="a"*64,suite="scoped",samples=144,appMs=9)),
                ("ready",dict(build=dict(revision=rev),inventory=dict(facts=100000),prepareMs=35)),
                ("boot",dict(beganMs=1000+n)),("cold",dict(coldMs=120)),
                ("http",dict(concurrency=1,ms=dict(n=144))),
                ("http",dict(concurrency=4,ms=dict(n=144))),
                ("end",dict(issued=297,errors=0,degraded=0,paused=0,outstanding=0,stale=0,
                            crossScope=0,processPeakKiB=1234))]]
        tail=dict(replicas=2,stage="joined",writes=0,totalConcurrency=[2,8],skewMs=1,
                  requests=594,wallToFirstMs=[120,121])
        rows=child(0)+child(1)+[tail]
        self.assertEqual(summarize(rows,rev)["requests"],594)
        for invalid in [rows[:-1], rows[1:], child(0)+child(0)+[tail],
                        rows[:-1]+[dict(tail,skewMs=3)], rows[:-1]+[dict(tail,requests=595)]]:
            with self.assertRaises(ValueError):
                summarize(invalid,rev)
        for i,k,v in [(6,"stale",1),(7,"sha256","b"*64),(13,"issued",296)]:
            changed=[r.copy() for r in rows]
            changed[i][k]=v
            with self.assertRaises(ValueError):
                summarize(changed,rev)
