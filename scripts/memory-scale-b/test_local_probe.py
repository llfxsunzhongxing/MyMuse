from copy import deepcopy
from datetime import datetime
from importlib.util import module_from_spec, spec_from_file_location
from unittest.mock import Mock, patch
import subprocess
import os
import sys
from tempfile import TemporaryDirectory
import json
from unittest import TestCase
from pathlib import Path

from run_local_probe import BENCH, REPO, boundary, continuation, reserve, stage, verify
from verify_local_probe import validate_frames, validate_prefix

spec = spec_from_file_location("budget", REPO / BENCH / "local_budget.py")
budget = module_from_spec(spec)
spec.loader.exec_module(budget)


class LocalProbeTests(TestCase):
    def test_page_preparation_is_distinct_and_partial_read_is_never_complete(self):
        from prime_million import pair, validate
        point = dict(bytes=4097*8192, boot="s", lists=1536, deadlocks=0,
                     idx_blks_read=0, idx_blks_hit=0, temp_bytes=0)
        report = dict(kind="pg-ivfflat-preparation-v1",revision="a"*40,session="b"*64,
                      completed=True,before=dict(point,at="2026-12-27T13:00:00+00:00"),
                      after=dict(point,at="2026-12-27T13:00:05+00:00"),
                      read=dict(rolledBack=True,blocks=4097,total=4097,windows=3,paused=0,
                                ms=1134,maxMs=208,lowMiB=811))
        validate(report)
        for change in (dict(rolledBack=False),dict(windows=2),dict(blocks=4096),dict(paused=81)):
            with self.assertRaises(ValueError):
                validate(dict(report,read={**report["read"],**change}))
        partial = dict(report,completed=False,read=dict(report["read"],blocks=4096,windows=2))
        validate(partial)
        first = dict(session=report["session"],before=dict(point,at="2026-12-27T13:00:06+00:00"))
        pair(report,first)
        with self.assertRaisesRegex(ValueError,"Preparation"):
            pair(partial,first)
        for change in (dict(session="x"*64),dict(before=report["before"]),
                       dict(before=dict(first["before"],boot="another"))):
            with self.assertRaisesRegex(ValueError,"Preparation"):
                pair(report,{**first,**change})
        with self.assertRaises(ValueError):
            validate(dict(partial,read=dict(partial["read"],blocks=4095)))

    def test_closing_error_never_replaces_worker_error_or_certifies_completion(self):
        from io import StringIO
        from contextlib import redirect_stderr
        from run_local_probe import record_stage
        before = dict(boot="A",at="2026-01-01T00:00:00Z",deadlocks=0,
                      temp_bytes=0,idx_blks_hit=0,idx_blks_read=1)
        after = dict(before,at="2026-01-01T00:00:01Z")
        frame = dict(completed=False,before=before)
        ledger = StringIO()
        busy = Mock(side_effect=ValueError("not idle"))
        with redirect_stderr(StringIO()), self.assertRaisesRegex(MemoryError,"stopped"):
            with record_stage(frame.copy(),ledger,busy):
                raise MemoryError("stopped")
        self.assertEqual(json.loads(ledger.getvalue()),frame)
        for close, meter in [(busy,None),(lambda:after,busy)]:
            ledger = StringIO()
            with self.assertRaisesRegex(ValueError,"not idle"):
                with record_stage(frame.copy(),ledger,close,meter):
                    pass
            self.assertIs(json.loads(ledger.getvalue())["completed"],False)
        ledger = StringIO()
        meter = Mock()
        with record_stage(frame.copy(),ledger,lambda:after,meter):
            pass
        meter.assert_called_once_with(True)
        self.assertEqual(json.loads(ledger.getvalue()),dict(frame,after=after,completed=True))

    def test_worker_receipts_explicitly_exclude_docker_and_do_not_accept_a_splice(self):
        from verify_worker_batches import KIND, binding, verify_samples
        sample = dict(samples=6,startFreeMiB=918,minFreeMiB=220,profile="shared-host-v1",
                      startCommitMiB=8123,minCommitMiB=3780,consecutiveBelow256=2,
                      bgePeakWorkingSetMiB=194,nodePeakWorkingSetMiB=183)
        frames = [dict(stage=f"panel{i}",revision="7"*40,sha256=str(i)*64,completed=True)
                  for i in range(6)]
        certificate = "5"*64
        result = dict(kind=KIND,dockerCounters=False,application=certificate,
                      measurements=[dict(binding(x),worker=sample.copy()) for x in frames])
        verify_samples(frames,result,certificate)
        for change in (
            lambda d:d.update(dockerCounters=True),
            lambda d:d.update(docker=[]),
            lambda d:d["measurements"].pop(),
            lambda d:d["measurements"].reverse(),
            lambda d:d["measurements"][0].update(sha256="9"*64),
            lambda d:d["measurements"][1]["worker"].update(minFreeMiB=181),
        ):
            broken = deepcopy(result)
            change(broken)
            with self.assertRaises(ValueError):
                verify_samples(frames, broken, certificate)

    def setUp(self):
        self.prior = dict(boot="2026-01-01T00:00:00+00:00", sharedBuffers=65536, lists=1536)
        self.row = dict(usr="mymuse_scale_b", db="mymuse_capacity1m", boot="2026-01-01 08:00:00+08",
                        version="160015", vector="0.8.7", valid=True, half=True, peers=0,
                        buffers="65536", lists="1536", bytes="24680", deadlocks="0",
                        idx_blks_read="15", idx_blks_hit="565", temp_bytes="100")

    def test_require_same_index_and_postgres_boot(self):
        result = verify(self.row, self.prior, "1m")
        self.assertEqual(result["idx_blks_hit"], 565)
        self.assertNotIn("usr", result)
        self.assertNotIn("db", result)
        for key, value in dict(usr="app", db="mymuse", boot="2026-01-01 09:00:01+08", peers=1,
                               version="160014", vector="0.7", buffers="4096", valid=False,
                               half=False, lists="768", idx_blks_read="-1", bytes=0).items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                verify({**self.row, key: value}, self.prior, "1m")

    def test_small_run_requires_both_reference_sets_then_http(self):
        from run_local_probe import BGE, PRESETS
        for size in ("10k", "100kv4"):
            with self.subTest(size=size), TemporaryDirectory() as folder, patch(
                    "run_local_probe.DATA", Path(folder)):
                root = Path(folder) / "reports"
                root.mkdir()
                first = PRESETS[size][0]
                def write(assisted):
                    path = root / f"oracle{first+int(assisted)}.json"
                    path.write_text(json.dumps(dict(scoped=True, assisted=assisted, scale=size,
                                                    model=BGE, samples=1200)), encoding="utf8")
                    return path
                x = write(False)
                with self.assertRaises(FileNotFoundError):
                    stage(size, "small", None)
                y = write(True)
                self.assertEqual(stage(size, "small", None), [
                    ("quality", "pg-quality.ts", [x, "--scoped"]),
                    ("quality", "pg-quality.ts", [y, "--scoped", "--assisted"]),
                    ("http", "pg-capacity-http.ts", ["--scoped"])])
                y.write_bytes(x.read_bytes())
                with self.assertRaisesRegex(ValueError, "oracle"):
                    stage(size, "small", None)
                self.assertEqual(len(stage(size, "raw", None)), 1)
                with self.assertRaisesRegex(ValueError, "Six-stage"):
                    stage(size, "six", None)
        with self.assertRaisesRegex(ValueError, "six-stage"):
            stage("1m", "small", None)

    def test_disjoint_inputs(self):
        with self.assertRaises(ValueError):
            stage("10k", "holdout", Path("."))
        with self.assertRaises(ValueError):
            stage("1m", "six", Path("."))
        with self.assertRaises(ValueError):
            stage("1m", "development", None)
        self.assertEqual(stage("1m", "development", Path("."))[0][2][-1], "development")

    def test_only_accept_fresh_and_strictly_paired_pg_windows(self):
        def point(i):
            return dict(lists=1536, bytes=500, boot="2025-12-01T00:00:00Z",
                        at=f"2026-01-01T00:00:{i:02d}Z", deadlocks=0,
                        temp_bytes=i, idx_blks_read=i, idx_blks_hit=i)
        hashes = [str(i)*64 for i in range(6)]
        names = ["quality", "quality", "http", "dialogue", "clues", "occupied"]
        frames = [dict(kind="pg-only-v1", session="a"*64, revision="b"*40, size="1m",
                       stage=f"{name}{5200+i}", completed=True, before=point(i*2),
                       sha256=hashes[i], after=point(i*2+1)) for i,name in enumerate(names)]
        def expect(rows, tick=4):
            validate_frames(rows,5200,"b"*40,hashes,datetime.fromisoformat(point(tick)["at"]))
        expect(frames)
        validate_prefix(frames[:1], 5200, "b"*40, hashes[:1], None)
        with self.assertRaises(ValueError):
            validate_prefix(frames[:3], 5200, "b"*40, hashes[:3], None)
        with self.assertRaises(ValueError):
            validate_frames(frames[:1], 5200, "b"*40, hashes[:1], None)
        with TemporaryDirectory() as directory, patch("run_local_probe.inspect_result") as inspect:
            path = Path(directory) / "history"
            write = lambda rows: path.write_bytes(b"".join(
                json.dumps(row).encode()+b"\n" for row in rows))
            write(frames[:2])
            prior = dict(boot=point(0)["boot"], at="2025-12-31T23:59:00Z")

            def resume(count=2, receipt="a"*64):
                inspect.side_effect = [(h, None) for h in hashes]
                return boundary(path, count, receipt, prior, "b"*40, 5200,
                                [("quality",)]*2, [], [])
            self.assertEqual(resume(), point(3))
            with self.assertRaises(ValueError):
                resume(1)
            with self.assertRaises(ValueError):
                resume(receipt="d"*64)
            for edit in [dict(completed=False), dict(session="f"*64), dict(sha256="8"*64),
                         dict(revision="d"*40), dict(stage="quality5200")]:
                write([frames[0], {**frames[1], **edit}])
                with self.assertRaises(ValueError):
                    resume()
            path.write_bytes(path.read_bytes().rstrip())
            with self.assertRaises(ValueError):
                resume()
        continuation(point(2), point(3))
        for edit in (dict(idx_blks_read=0), dict(deadlocks=1), dict(at=point(2)["at"])):
            with self.assertRaises(ValueError):
                continuation(point(2), {**point(3), **edit})
        for k,v in dict(deadlocks=1, lists=512, boot="2024-01-01T00:00:00Z", extra="data",
                        idx_blks_read=0, at=point(1)["at"]).items():
            rows = deepcopy(frames)
            rows[3]["after"][k] = v
            with self.subTest(key=k), self.assertRaises(ValueError):
                expect(rows)
        for k,v in dict(revision="c"*40, completed=False, sha256=hashes[1], session="d"*64).items():
            rows = deepcopy(frames)
            rows[4][k] = v
            with self.subTest(key=k), self.assertRaises(ValueError):
                expect(rows)
        with self.assertRaises(ValueError):
            expect(frames, 8)
        with self.assertRaises(ValueError):
            expect(frames[:-1])

    def test_docker_reads_enclose_the_pg_batch_and_match_the_index(self):
        from verify_batches import application_digest, paired, memory
        self.assertEqual(application_digest(b"{\r\n}\r\n"), application_digest(b"{\n}\n"))
        self.assertNotEqual(application_digest(b"{\n}\n"), application_digest(b"{}\n"))
        pg = dict(stage="quality5200", revision="b"*40, completed=True)
        frame = dict(**pg, before=dict(boot="X", deadlocks=0, bytes=45, lists=1536,
                       idx_blks_hit=42, idx_blks_read=41, temp_bytes=43, at="2026-02-01T15:00:03Z"))
        frame["after"] = dict(frame["before"], at="2026-02-01T15:00:04Z")
        first = dict(boot="X", deadlocks=0, indexBytes=45, lists=1536, indexHits=40,
                     indexReads=40, tempBytes=40, at="2026-02-01T15:00:02Z")
        last = dict(first, indexHits=44, indexReads=44, tempBytes=44, at="2026-02-01T15:00:05Z")
        paired(frame, dict(**pg, before=first, after=last))
        for change in (dict(indexBytes=46), dict(boot="Y"), dict(deadlocks=1), dict(indexHits=41),
                       dict(at="2026-02-01T15:00:03Z")):
            with self.assertRaises(ValueError):
                paired(frame, dict(**pg, before=first, after={**last,**change}))
        stats = dict(samples=4, startFreeMiB=4096, minFreeMiB=1261,
                     bgePeakWorkingSetMiB=148, nodePeakWorkingSetMiB=114)
        self.assertEqual(memory(stats), stats)
        for change in (dict(samples=0), dict(minFreeMiB=511), dict(minFreeMiB=4097),
                       dict(startFreeMiB=4095), dict(startFreeMiB=True),
                       dict(nodePeakWorkingSetMiB=621), dict(bgePeakWorkingSetMiB=4)):
            with self.assertRaises(ValueError):
                memory({**stats,**change})

    def test_meter_uses_the_interpreter_instead_of_a_launcher(self):
        env = os.environ.copy()
        exe = budget.interpreter(env)
        probe = "import json,os,sys;print(json.dumps([os.getpid(),sys.prefix,sys.executable]))"
        with subprocess.Popen([exe,"-B","-c",probe],env=env,stdout=subprocess.PIPE) as process:
            pid, prefix, target = json.loads(process.communicate(timeout=10)[0])
            self.assertEqual(process.returncode,0)
            self.assertEqual(pid, process.pid)
            self.assertEqual(prefix, sys.prefix)
            self.assertEqual(target, sys.executable)

    def test_reserve_starts_with_the_cold_database_not_just_the_model(self):
        self.assertEqual([reserve(size) for size in ("10k","100kv4","1m")], [2048,2560,4096])
        self.assertEqual(reserve("1m",5120),5120)
        with patch.object(budget,"available",return_value=3000):
            with self.assertRaises(RuntimeError):
                budget.admit(reserve("1m"))
            self.assertEqual(budget.admit(reserve("100kv4")),3000)

    def test_minimum_free_option_cannot_lower_the_cold_start_reserve(self):
        for size in ("1m", "100kv4", "10k"):
            floor = reserve(size)
            self.assertEqual(reserve(size, floor), floor)
            for bad in (floor-1, 0, False, float(floor), str(floor)):
                with self.subTest(size=size, bad=bad), self.assertRaises(ValueError):
                    reserve(size, bad)

    def test_pressure_aborts_own_batch_without_pausing_a_timed_request(self):
        for points, working, fails in [([490], 60, True), ([720]*4, 60, True),
                                      ([2000], 400, True), ([530,800,560,570], 100, False)]:
            with self.subTest(points=points), TemporaryDirectory() as directory:
                worker, server = Mock(), Mock()
                worker.poll.return_value = None if fails else 0
                worker.wait.side_effect = [subprocess.TimeoutExpired("timer", 1)]*(len(points)-1)+[0]
                file = Path(directory)/"metrics.json"
                with patch.object(budget,"available",side_effect=points), patch.object(
                        budget, "peak", return_value=working):
                    if fails:
                        with self.assertRaises(MemoryError):
                            budget.track(worker, server, file, 2048)
                        worker.terminate.assert_called_once_with()
                    else:
                        self.assertEqual(budget.track(worker, server, file, 2048),0)
                        worker.terminate.assert_not_called()
                self.assertEqual(json.loads(file.read_bytes())["minFreeMiB"],min(points))
                server.terminate.assert_not_called()

    def test_shared_policy_has_its_own_admission_boundary_and_evidence_identity(self):
        from verify_batches import memory, memory_kind, SHARED_KIND
        with patch.object(budget, "windows_memory", return_value=(512, 3072)):
            self.assertEqual(budget.starting_memory(None), (512, 3072))
            with self.assertRaises(RuntimeError):
                budget.starting_memory(4096)
        for point in ((511,8192),(4096,3071)):
            with patch.object(budget, "windows_memory", return_value=point), self.assertRaises(RuntimeError):
                budget.starting_memory(None)
        sample = dict(samples=6, startFreeMiB=918, minFreeMiB=220, profile="shared-host-v1",
                      startCommitMiB=8123, minCommitMiB=3244, consecutiveBelow256=2,
                      nodePeakWorkingSetMiB=168, bgePeakWorkingSetMiB=154)
        self.assertEqual(memory_kind([sample]*6), SHARED_KIND)
        self.assertEqual(memory(sample, True), sample)
        with self.assertRaises(ValueError):
            memory(sample)
        with self.assertRaises(ValueError):
            memory_kind([sample, {}])
        for change in (dict(consecutiveBelow256=4),dict(consecutiveBelow256=0),dict(minFreeMiB=191),
                       dict(startCommitMiB=3000), dict(minCommitMiB=1535),dict(profile="other"),
                       dict(startFreeMiB=511), dict(minCommitMiB=9000), dict(consecutiveBelow256=True)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                memory({**sample, **change}, True)

    def test_commit_pressure_or_sustained_low_available_memory_stops_synthetic_process(self):
        from verify_batches import memory
        for points, fail in (([(450,1535)],True), ([(191,4096)],True), ([(250,4096)]*4,True),
                             ([(245,2340)]*3+[(296,2407),(221,2533)],False)):
            with self.subTest(samples=len(points)), TemporaryDirectory() as directory:
                worker, server = Mock(), Mock()
                worker.poll.return_value = None if fail else 0
                worker.wait.side_effect = [subprocess.TimeoutExpired("timer", 1)]*(len(points)-1)+[0]
                file = Path(directory)/"measured.json"
                with patch.object(budget,"windows_memory",side_effect=points), patch.object(
                        budget,"peak",return_value=164):
                    if fail:
                        with self.assertRaises(MemoryError):
                            budget.track(worker,server,file,704,4311)
                        worker.terminate.assert_called_once_with()
                    else:
                        self.assertEqual(budget.track(worker,server,file,704,4311),0)
                        sample = memory(json.loads(file.read_bytes()), True)
                        self.assertEqual(sample["consecutiveBelow256"], 3)
                        self.assertEqual(sample["minCommitMiB"], 2340)
                        worker.terminate.assert_not_called()
                    server.terminate.assert_not_called()

    def test_low_memory_denies_loading_another_model(self):
        with patch.object(budget, "available", return_value=2047):
            with self.assertRaises(RuntimeError):
                budget.admit(2048)
            for value in (True, 0, -1, 1023, 1024.5):
                with self.assertRaises(ValueError):
                    budget.admit(value)
            self.assertEqual(budget.admit(2047), 2047)
