"""Paired rank changes must reconcile with both runs and the independent quote audit."""
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from audit_rank_changes import compare, verify
from score_capacity import GROUPS


class PairedRanksTests(unittest.TestCase):
    def setUp(self):
        self.logs = ["a" * 64, "b" * 64]
        self.trial = dict(queryHash="c" * 64, groups={
            group: dict(first=90, hit=120, answerable=150, abstainedPositive=20)
            for group in GROUPS[:-2]
        })
        self.panel = dict(queryHash=self.trial["queryHash"], logs=self.logs[:], groups={
            # Two questions gain first place but two others fall from it.
            group: [[88, 2, 0, 0], [2, 28, 0, 0], [0, 0, 10, 0], [0, 0, 0, 20]]
            for group in GROUPS[:-2]
        })

    def test_compensating_rank_changes_preserve_both_margins(self):
        verify(self.panel, self.trial, self.trial, self.logs)
        for bad in (-1, True, 2.0, 3):
            with self.subTest(value=bad), self.assertRaises(ValueError):
                probe = deepcopy(self.panel)
                probe["groups"]["paraphrase"][0][1] = bad
                verify(probe, self.trial, self.trial, self.logs)
        # Same row counts, different distribution in the follow-up.
        self.panel["groups"]["dependency"][0] = [90, 0, 0, 0]
        with self.assertRaisesRegex(ValueError, "totals"):
            verify(self.panel, self.trial, self.trial, self.logs)

    def test_margins_cannot_substitute_for_full_text_check(self):
        body = {"groups": {"long-tail": {"oneRecord": {
            "000": 88, "001": 2, "010": 2, "011": 28, "222": 10, "333": 20,
        }}}}
        verify(self.panel, self.trial, self.trial, self.logs, body)
        self.panel["groups"]["long-tail"][:2] = [[90, 0, 0, 0], [0, 30, 0, 0]]
        with self.assertRaisesRegex(ValueError, "full-text"):
            verify(self.panel, self.trial, self.trial, self.logs, body)

    def test_do_not_pair_a_different_prompt_or_reuse_a_run(self):
        with self.assertRaises(ValueError):
            verify(self.panel, self.trial, dict(self.trial, queryHash="d" * 64), self.logs)
        self.panel["logs"][1] = self.logs[0]
        with self.assertRaises(ValueError):
            verify(self.panel, self.trial, self.trial, self.panel["logs"])

    def test_all_negatives_must_be_present_in_the_inputs(self):
        with TemporaryDirectory() as directory:
            questions = Path(directory) / "short.jsonl"
            questions.write_bytes(b"{}\n" * 900)
            with self.assertRaisesRegex(ValueError, "negatives"):
                compare(questions, Path("old"), Path("new"))
