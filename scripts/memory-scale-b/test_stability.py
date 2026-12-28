import json
from pathlib import Path
import tempfile
import unittest

from score_raw_pairs import records_from_log
from score_stability import cold


class StabilityChecks(unittest.TestCase):
    def test_node_warning_only_at_start(self):
        note = (b"(node:442) ExperimentalWarning: Transform Types is an experimental feature "
                b"and might change at any time\n"
                b"(Use `node --trace-warnings ...` to show where the warning was created)\n")
        self.assertEqual(records_from_log(note + b"{}\n"), [{}])
        for data in (b"error\n{}", b"{}\n" + note, note + note + b"{}"):
            with self.assertRaises(json.JSONDecodeError):
                records_from_log(data)

    def test_cold_requires_all_requests_and_residency_check(self):
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            meta = dict(exit=0, sharedBlocks=0, pages=dict(bytes=10**10, resident=0))
            sample = dict(times=[1]*24, prepared=200, model="synthetic",
                          vector=dict(count=24, failures=0, cancellations=0, unbudgeted=0))
            def probe():
                (base / "cold1.json").write_text(json.dumps(meta))
                (base / "cold1.log").write_text(json.dumps(sample))
                return cold(base, 1)
            self.assertEqual(probe()["wavesMaxMs"], [1, 1, 1])
            sample["times"][23] = -1
            with self.assertRaisesRegex(Exception, "Invalid cold run"):
                probe()
            sample["times"][23] = 1
            meta["pages"]["resident"] = 1024
            with self.assertRaisesRegex(Exception, "Invalid cold run"):
                probe()
