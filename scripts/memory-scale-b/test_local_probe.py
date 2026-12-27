from copy import deepcopy
from datetime import datetime
from unittest import TestCase
from pathlib import Path

from run_local_probe import stage, verify
from verify_local_probe import validate_frames


class LocalProbeTests(TestCase):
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
