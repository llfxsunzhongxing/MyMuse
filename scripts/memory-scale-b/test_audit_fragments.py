"""Adversarial fixtures for the full-body check, independent of retrieval ranking."""
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from audit_fragments import profile, scan


class BodyMatches(unittest.TestCase):
    def test_distinct_scoped_values_count_once_even_when_repeated_mid_sentence(self):
        at = datetime(2025, 4, 1, tzinfo=timezone.utc)
        q = dict(owner="one", agentId="a", category="similar-entity",
                 query="同样是课程，与「设备编号ＤＺ－７３８」对应的那条记录是什么？",
                 allowedVersions=[dict(key="课程:甲", id="target", revision=1)])
        needle = "设备编号dz-738"
        seed = dict(owner="one", agentId="a", id="target", factKey="课程:甲",
                    revision=1, value=needle+"号", status="active", validUntil=None,
                    validFrom="2025-01-01T00:00:00Z", knownAt="2025-02-01T00:00:00Z")
        rows = [seed, dict(seed, id="other", factKey="课程:乙", value="第二批"+needle+"。"+needle),
                dict(seed, id="ignored", factKey="维修:甲"),
                dict(seed, id="not-ours", owner="two"), dict(seed, id="other-agent", agentId="b")]
        with TemporaryDirectory() as tmp:
            file = Path(tmp)/"source"
            original = b"".join((json.dumps(r)+"\n").encode() for r in rows)
            file.write_bytes(original)
            a, b, digest = scan(file, [q], 3, at)
            self.assertEqual((a[0], b[0]), (1, 2))
            self.assertEqual(digest, hashlib.sha256(original).hexdigest())
            trajectory = profile([q], a, b, [{0:v} for v in ("first", "abstained", "abstained")],
                                 digest, "input", ["a", "b", "c"])
            self.assertEqual(trajectory["groups"][q["category"]]["alsoInBody"], {"033": 1})
            self.assertNotIn(needle, json.dumps(trajectory, ensure_ascii=False))
            for mutation in (dict(validUntil="2025-03-01T00:00:00Z"), dict(revision=2),
                             dict(status="inactive"), dict(knownAt="2025-05-01T00:00:00Z"),
                             dict(factKey="课程:丙")):
                file.write_text(json.dumps(dict(seed, **mutation)), encoding="utf-8")
                with self.subTest(change=mutation), self.assertRaises(ValueError):
                    scan(file, [q], 1, at)
            file.write_bytes(original+original)
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                scan(file, [q], 6, at)
