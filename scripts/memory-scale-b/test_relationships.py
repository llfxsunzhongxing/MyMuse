import json
from pathlib import Path
import tempfile
import unittest
from score_relationships import transfer


class ContrastChecks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.data = dict(calls=32, build="candidate",
                         casesHash="c9033e732fcb60e2b96abd7d324770815992344885c57d2be19ac96a41b74df6",
                         results=[[[True,False],[False,False]] for _ in range(16)])

    def grade(self):
        (self.folder/"transfer.json").write_text(json.dumps(self.data), encoding="utf-8")
        return transfer(self.folder, "transfer")

    def test_distinguish_missing_target_from_non_target_and_control_alerts(self):
        self.data["results"][3] = [[False,True],[False,False]]
        self.data["results"][5] = [[True,False],[True,True]]
        result = self.grade()
        self.assertEqual([3],result["missed"])
        self.assertEqual([5],result["controlAlerts"])
        self.assertEqual([[3,0],[5,1]],result["otherAlerts"])

    def test_incomplete_run_is_not_a_clean_panel(self):
        self.data["results"].pop()
        with self.assertRaises(ValueError):
            self.grade()

    def test_integer_flags_are_not_verified_booleans(self):
        self.data["results"][1][0][0] = 1
        with self.assertRaises(ValueError):
            self.grade()
