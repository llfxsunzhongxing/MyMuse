from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest

from audit_openings import openings, paired_table, table, StructuredClues, verify_changes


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

    def test_id_ownership_utc_days_and_versioned_dependency_are_distinct(self):
        target = dict(key="计划:采购:1", revision=1, id="a")
        edge = dict(key="报价", revision=4)
        cases = [
            ("exact-id", "请查找编号 PR-2026-23147 对应的记录。"),
            ("specified-date", "2026-03-08 当天关于采购的记录是什么？"),
            ("dependency", "采购依赖的上游记录和当前结论分别是什么？"),
        ]
        rows = [dict(category=k, query=q, answerable=True,
                     allowedVersions=[target, edge] if k=="dependency" else [target])
                for k, q in cases]
        day = datetime.fromisoformat("2026-03-09T02:00:00+08:00")
        first = dict(id="a", factKey="计划:采购:1", revision=1, depends=[edge],
                     businessId="PR-2026-23147")
        clues = StructuredClues(rows)
        clues.add(first, day)
        for i in range(8):
            clues.add(dict(first, id=str(i), factKey=f"计划:采购:{i+2}", depends=[],
                           businessId="other", value="引用 PR-2026-23147"), day)
        clues.add(dict(first, id="b", factKey="其他", depends=[]), day)
        counts = clues.results()
        self.assertEqual(counts, {0:2, 1:9, 2:1})
        issues = dict(missed=[1], absent=[], wrongFirst=[0], zeroBased=True)
        panel = table(rows, counts, issues, True)
        self.assertEqual(panel["exact-id"]["twoToEight"]["later"], 1)
        self.assertEqual(panel["specified-date"]["overEight"]["unrelated"], 1)
        self.assertEqual(panel["dependency"]["one"]["first"], 1)
        with self.assertRaisesRegex(ValueError,"mismatch"):
            clues.add(first, day)
        with self.assertRaisesRegex(ValueError,"version"):
            StructuredClues(rows).add(dict(first, depends=[dict(edge,revision=3)]), day)
        with self.assertRaisesRegex(ValueError,"Missing structured"):
            StructuredClues(rows).results()

    def test_first_rank_totals_can_hide_a_gain_and_a_regression(self):
        rows = [dict(category="long-tail", answerable=True) for _ in range(3)]
        same = {0: 1, 1: 1, 2: 1}
        a = dict(missed=[0], absent=[0], wrongFirst=[2], zeroBased=True)
        b = dict(missed=[1], absent=[1], wrongFirst=[2], zeroBased=True)
        def panel(issues, log):
            return dict(log=log, queryHash="q", corpus="c", groups=table(rows, same, issues),
                        structured=table(rows, {}, issues, True))
        before, after = panel(a, "a"), panel(b, "b")
        self.assertEqual(before["groups"], after["groups"])
        tables = paired_table(rows, same, {}, a, b)
        after["paired"] = dict(baseline="a", tables=tables)
        grid = tables["long-tail"]["oneOpening"]
        self.assertEqual(grid[0][3], 1)
        self.assertEqual(grid[3][0], 1)
        verify_changes(before, after)
        with self.assertRaisesRegex(ValueError, "Wrong paired"):
            verify_changes(dict(before, queryHash="other"), after)
        grid[0][3] = 0
        with self.assertRaisesRegex(ValueError, "margins"):
            verify_changes(before, after)
        grid[0][3] = True
        with self.assertRaisesRegex(ValueError, "Invalid rank"):
            verify_changes(before, after)
