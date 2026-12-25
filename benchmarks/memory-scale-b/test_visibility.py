"""Negative controls for the time-aware generated label audit."""
from unittest import TestCase

from audit_visibility import check_rows


T0, T1, T2 = (f"2026-01-0{d}T00:00:00.000Z" for d in range(1, 4))


def row(key="main", rev=1, known=T0, **changes):
    return dict(owner="person", agentId="default", domain="project", factKey=key,
                id=f"{key}-{rev}", revision=rev, businessId="PR-2026-54321", layer="fact",
                knownAt=known, validFrom=T0, status="active", value="subject", text="subject",
                **{"suspends": [], "depends": [], **changes})


def ref(r):
    return dict(id=r["id"], revision=r["revision"], key=r["factKey"], domain=r["domain"])


def question(*expected, valid_at=T2, known_at=T2, category="specified-date", exclude=()):
    return dict(owner="person", agentId="default", id="q", category=category, query="PR-2026-54321",
                validAt=valid_at, knownAt=known_at, allowedVersions=list(map(ref, expected)),
                mustExcludeVersions=list(map(ref, exclude)), answerable=bool(expected),
                requiredEvidence=["subject"] if expected else [])


class Visibility(TestCase):
    def test_retroactive_correction_and_half_open_bounds(self):
        old, new = row(), row(rev=2, known=T1, validUntil=T2)
        def evaluate(q):
            return check_rows([q], lambda: iter((old, new)))["passed"]
        self.assertTrue(evaluate(question(old, valid_at=T0, known_at=T0, exclude=[new])))
        self.assertFalse(evaluate(question(new, valid_at=T0, known_at=T0)))
        self.assertTrue(evaluate(question(new, valid_at=T0, known_at=T1, exclude=[old])))
        self.assertFalse(evaluate(question(old, valid_at=T0, known_at=T2)))
        self.assertFalse(evaluate(question(new, valid_at=T2, known_at=T2)))
        self.assertTrue(evaluate(question(old, valid_at=T2, known_at=T2)))

    def test_suspension_invalidates_dependency_and_survives_wrong_agent(self):
        source = row("upstream")
        result = row(depends=[dict(key="upstream", revision=1)])
        neighbor = row("block", suspends=["upstream"])
        q = question(result, source, category="dependency")
        def evaluate(extra):
            return check_rows([q], lambda: iter((result, source, extra)))
        self.assertEqual(evaluate(neighbor)["violations"], {"invisiblePositive": 1})
        self.assertTrue(evaluate({**neighbor, "agentId": "another"})["passed"])
        q["allowedVersions"].reverse()
        self.assertIn("invalidEdge", evaluate({**neighbor, "owner": "other"})["violations"])

    def test_foreign_lookalike_and_tampered_required_evidence(self):
        own = row()
        foreign = {**row("other"), "owner":"customer"}
        q = question(category="cross-scope-bait", exclude=[foreign])
        self.assertTrue(check_rows([q], lambda: iter([foreign]))["passed"])
        self.assertIn("ambiguousBait", check_rows([q], lambda: iter((own, foreign)))["violations"])
        changed = {**question(own), "requiredEvidence":["not present"]}
        self.assertIn("missingEvidence", check_rows([changed], lambda: iter([own]))["violations"])
