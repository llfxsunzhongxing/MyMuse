from unittest import TestCase
from pathlib import Path

from run_local_probe import stage, verify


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
