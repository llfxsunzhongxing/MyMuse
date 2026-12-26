"""Mutation checks for the portable December 25 evidence package."""
import unittest
from pathlib import Path

import verify_aggregates as audit
from audit_ambiguity import first_rank, group


FOLDER = Path(__file__).resolve().parents[2] / "docs/verification/2026-12-25-memory-scale"


class PublicEvidenceTests(unittest.TestCase):
    def test_one_context_cannot_answer_five_unrelated_pairs_in_eight_slots(self):
        cases = [dict(owner="o", agentId="a", validAt=0, knownAt=0, query="q", answerable=True,
                      allowedVersions=[dict(key=str(j), id=j) for j in (i, i + 1)])
                 for i in range(0, 10, 2)]
        self.assertEqual(group(cases)["completeUpperBound"], 4)
        cases[0]["agentId"] = "b"
        self.assertEqual(group(cases)["completeUpperBound"], 5)
        cases[0]["allowedVersions"][0]["key"] = "1"
        with self.assertRaisesRegex(ValueError, "two distinct"):
            group(cases)

    def test_visible_prompt_can_repeat_but_share_a_valid_first_key(self):
        cases = [dict(owner="a", agentId="worker", query="same", knownAt=index,
                      category=str(index), id=str(index), answerable=True,
                      allowedVersions=[dict(key=v) for v in keys])
                 for index, keys in enumerate((["x"], ["x","y"], ["z"]))]
        cases.extend([dict(cases[0], owner="other"), dict(cases[0], agentId="other"),
                      dict(cases[0], answerable=False, allowedVersions=[])])
        result = first_rank(cases)
        self.assertEqual((result["questions"], result["contexts"], result["top1UpperBound"]),
                         (5, 3, 4))
        self.assertNotIn("worker", str(result))
        cases[1]["allowedVersions"][1]["key"] = "x"
        with self.assertRaisesRegex(ValueError, "target list"):
            first_rank(cases)

    def test_reject_unsupported_clarification_claims(self):
        data = audit.read(FOLDER, "capacity.json")
        data["dependencyAudit"]["100kv4"]["plain"]["completeUpperBound"] = 150
        with self.assertRaisesRegex(ValueError, "Dependency bound"):
            audit.capacity(data)

    def test_reject_switch_at_an_incomplete_generation(self):
        data = audit.read(FOLDER, "capacity.json")
        data["generationSteps"][1]["counts"][1]["facts"] = 768
        with self.assertRaisesRegex(ValueError, "Partial generation"):
            audit.capacity(data)

    def test_published_arithmetic_and_links(self):
        audit.capacity(audit.read(FOLDER, "capacity.json"))
        audit.stability(audit.read(FOLDER, "stability.json"))
        audit.semantic(audit.read(FOLDER, "semantic.json"))

    def test_cannot_swap_quality_between_builds(self):
        data = audit.read(FOLDER, "capacity.json")
        repeats = [r for r in data["trials"] if r["size"] == "1m"]
        self.assertEqual(repeats[0]["qualityRuns"], repeats[1]["qualityRuns"])
        repeats[1]["build"]["revision"] = "a" * 40
        with self.assertRaisesRegex(ValueError, "quality run"):
            audit.capacity(data)

    def test_negative_examples_are_part_of_the_denominator(self):
        data = audit.read(FOLDER, "capacity.json")
        data["trials"][0]["plain"]["groups"]["no-answer"]["negative"] -= 1
        with self.assertRaises(ValueError):
            audit.capacity(data)

    def test_short_or_interrupted_run_cannot_pass_a_long_window(self):
        data = audit.read(FOLDER, "stability.json")
        data["windows"][-1]["effectiveSeconds"] = 120
        with self.assertRaisesRegex(ValueError, "continuous"):
            audit.stability(data)
        data = audit.read(FOLDER, "stability.json")
        data["matrix"][0].update(kind="matrix", smoke=False, **{"pass": True})
        with self.assertRaisesRegex(ValueError, "Short run"):
            audit.stability(data)

    def test_no_zero_in_place_of_missing_dispatch_metric(self):
        data = audit.read(FOLDER, "stability.json")
        data["matrix"][0]["cells"][0]["assertions"]["duplicateExternalWrites"] = 0
        with self.assertRaisesRegex(ValueError, "Unmeasured"):
            audit.stability(data)

    def test_library_comparison_pins_the_same_runner_and_inputs(self):
        data = audit.read(FOLDER, "semantic.json")
        data["libraryAudit"]["checks"][0]["source"]["runner"] = "f" * 64
        with self.assertRaisesRegex(ValueError, "Library comparison"):
            audit.semantic(data)

    def test_cannot_upgrade_regression_to_first_opening(self):
        data = audit.read(FOLDER, "semantic.json")
        data["decisions"][-1]["kind"] = "additional-opening"
        with self.assertRaisesRegex(ValueError, "Blind versus regression"):
            audit.semantic(data)

    def test_replay_must_match_the_decision_payload(self):
        data = audit.read(FOLDER, "semantic.json")
        data["actions"][0]["source"]["responses"] = "a" * 64
        with self.assertRaisesRegex(ValueError, "lineage"):
            audit.semantic(data)

    def test_no_reclassification_of_known_forbidden_writes(self):
        data = audit.read(FOLDER, "semantic.json")
        first = data["actions"][0]
        self.assertGreater(first["rounds"][0]["blockedWrites"], 0)
        first["pass"] = True
        with self.assertRaisesRegex(ValueError, "Replay verdict"):
            audit.semantic(data)


if __name__ == "__main__":
    unittest.main()
