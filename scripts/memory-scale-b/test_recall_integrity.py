"""Exercise summary consistency without any private measurements."""
from copy import deepcopy
from unittest import TestCase

from score_actions import PERSONAL_SEARCH
from score_capacity import BGE
from score_cues import ORIGINAL, PINS, RUNNER
from verify_recall import cues, transitions


class AggregateTests(TestCase):
    def test_change_requires_corresponding_losses_and_denominator(self):
        before = {"first":3, "hit":4}
        after = {"first":4, "hit":4}
        changes = {"first":dict(kept=2, lost=1, gained=2), "hit":dict(kept=3, lost=1, gained=1)}
        transitions(before, after, changes, 5)
        with self.assertRaises(ValueError):
            transitions(before, after, changes, 4)
        with self.assertRaises(ValueError):
            transitions(before, after, {**changes, "first":dict(kept=2, lost=0, gained=2)}, 5)

    def test_cue_reports_require_the_intended_model_and_keep_failed_questions(self):
        part = "holdout"
        fixture = dict(questionAuthoring={part:[dict(issued=248)]})
        score = dict(n=256, issued=248, first=202, hit=237, strictFirst=200, strictHit=231,
                     clarify=6, abstained=4)
        def leg(k, marker):
            return dict(sha256=marker*64, model=BGE, runner=RUNNER,
                        build=dict(revision=marker*40, searchHash=k),
                        vectorSql=dict(failures=0, cancellations=0), total=deepcopy(score),
                        domains=dict(sample=deepcopy(score)))
        report = dict(part=part, panel=PINS[part], authoring=fixture["questionAuthoring"][part],
                      trials=[leg(ORIGINAL, "0"), leg(PERSONAL_SEARCH, "1")],
                      paired={k:dict(kept=score[k],gained=0,lost=0) for k in ("first","hit")})
        model = report["trials"][1]["build"]
        cues(report, part, model, fixture)
        for update in (
            lambda t:t["trials"].reverse(),
            lambda t:t["trials"][1]["total"].update(n=248),
            lambda t:t["trials"][1]["domains"]["sample"].update(issued=256),
            lambda t:t["trials"][0].update(model="unknown"),
            lambda t:t["trials"][1]["vectorSql"].update(failures=1),
            lambda t:t["trials"][1].update(sha256="0"*64),
            lambda t:t["paired"]["first"].update(lost=1),
        ):
            changed = deepcopy(report)
            update(changed)
            with self.assertRaises(ValueError):
                cues(changed, part, model, fixture)
