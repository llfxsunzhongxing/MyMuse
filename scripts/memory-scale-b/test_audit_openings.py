from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest

from audit_openings import openings, table


class OpeningTests(unittest.TestCase):
    def test_shared_text_cross_scope_and_layer(self):
        basis = dict(owner="A", agentId="work", status="active", revision=1,
                     validFrom="2025-06-01T12:00:00Z", validUntil=None,
                     knownAt="2025-09-01T10:00:00Z", value="手续清单附备案号 ＡＢ－２０２６")
        rows = [dict(owner="A", agentId="work", category="long-tail", answerable=True,
                     query="手续清单附备案号 AB-2……这段记录最后提到什么？",
                     allowedVersions=[dict(key="登记",id="a")]),
                dict(owner="A", agentId="work", category="similar-entity", answerable=True,
                     query="同样是登记，与「手续清单附备案号 AB-2」对应的那条记录是什么？",
                     allowedVersions=[dict(key="登记",id="a")])]
        facts = [dict(basis,factKey="登记",id="a"),
                 dict(basis,factKey="清单",id="b",layer="goal"),
                 dict(basis,factKey="登记2",id="c",agentId="other"),
                 dict(basis,factKey="登记3",id="d",owner="B")]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "synthetic.jsonl"

            def run():
                path.write_text("".join(json.dumps(x)+"\n" for x in facts), encoding="utf8")
                return openings(path,rows,2,datetime(2026,1,1,tzinfo=timezone.utc))

            seen, _ = run()
            self.assertEqual(seen,{0:2, 1:1})
            issues = dict(missed=[0],absent=[0],wrongFirst=[1],zeroBased=True)
            buckets = table(rows,seen,issues)
            self.assertEqual(buckets["long-tail"]["multipleOpenings"]["abstained"], 1)
            self.assertEqual(buckets["similar-entity"]["oneOpening"]["later"], 1)
            for changed in (dict(absent=[1]), dict(missed=[0,1]), dict(wrongFirst=[2]),
                            dict(wrongFirst=[1,1]),dict(zeroBased=False)):
                with self.assertRaises(ValueError):
                    table(rows,seen,{**issues,**changed})
            facts[0]["status"]="retracted"
            with self.assertRaisesRegex(ValueError,"current fixture"):
                run()
            del facts[0]
            with self.assertRaisesRegex(ValueError,"missing target"):
                run()
