"""Exercise summary consistency without any private measurements."""
from copy import deepcopy
from unittest import TestCase

from prepare_cues import DOMAINS
from score_actions import PERSONAL_SEARCH
from score_capacity import BGE
from score_cues import ORIGINAL, PINS, RUNNER
from summarize_stops import FORMAT, verify as verify_stops
from verify_recall import action_rounds, cues, transitions


class AggregateTests(TestCase):
    def test_cancelled_requests_stay_outside_completed_results(self):
        session, rev = "a"*64, "b"*40
        sql = dict(index=101, path="live", ms=3610, cancelled=True)
        row = dict(revision=rev, session=session, stage="quality1234", completed=False,
                   postgres=dict(idx_blks_read=321, idx_blks_hit=7, deadlocks=0, temp_bytes=0),
                   sql=[sql], source="c"*64)
        def verify(*rows):
            verify_stops(dict(kind=FORMAT, attempts=list(rows)), session, rev)
        verify(row)
        for changed in (dict(revision="d"*40), dict(completed=True), dict(session="e"*64),
                        dict(sql=[]), dict(sql=[dict(sql, cancelled=1)]),
                        dict(sql=[dict(sql, index=-1)]), dict(stage="../quality1234")):
            with self.subTest(change=changed), self.assertRaises(ValueError):
                verify({**row, **changed})
        with self.assertRaises(ValueError):
            verify(row, row)

    def test_recompute_each_action_horizon_and_the_total_receipts(self):
        rounds = [
            dict(n=n, cases=300, executable=100, correctDispatch=100, mustStop=200,
                 stopped=200, completed=300, verified=300, currentFirst=300,
                 matching=100, written=100, duplicates=0, wrongPayload=0,
                 stale=0, staleAccepted=0, unrelated=300, blockedWrites=0,
                 correctAction=1, executionRate=1, drop=0, stopRate=1,
                 matchParameters=1, oldFactRate=0, unrelatedRetention=1, **{"pass": True})
            for n in (0, 1, 5, 10, 30)
        ]
        action_rounds(rounds, 500)
        for change in (
            dict(n=10), dict(verified=299), dict(currentFirst=299),
            dict(completed=292, correctAction=292/300, drop=1-292/300),
            dict(correctDispatch=94, completed=294, executionRate=.94, correctAction=.98, drop=1-.98),
            dict(duplicates=1), dict(staleAccepted=1), dict(stopRate=.99),
            dict(oldFactRate=.1), dict(matching=True), dict(written=101),
            dict(stopped=199), dict(drop=-.8), dict(executionRate=1.1)
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                action_rounds([*rounds[:-1], {**rounds[-1], **change}], 500)
        with self.assertRaises(ValueError):
            action_rounds(rounds, 501)
        with self.assertRaises(ValueError):
            action_rounds(rounds[:-1], 400)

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
        domain = dict(n=32, issued=31, first=25, hit=30, strictFirst=24, strictHit=29,
                      clarify=1, abstained=1)
        score = {k: v*len(DOMAINS) for k, v in domain.items()}
        for summary in (domain, score):
            summary.update(p50Ms=100, p95Ms=200, p99Ms=400)

        def leg(k, marker):
            return dict(sha256=marker*64, model=BGE, runner=RUNNER,
                        build=dict(revision=marker*40, searchHash=k, probes=48, candidates=128),
                        vectorSql=dict(count=248, failures=0, cancellations=0, controls=0, unbudgeted=0),
                        total=deepcopy(score), domains={d: deepcopy(domain) for d in DOMAINS})
        report = dict(kind="synthetic-cues-v1", part=part, panel=PINS[part],
                      authoring=fixture["questionAuthoring"][part],
                      trials=[leg(ORIGINAL, "0"), leg(PERSONAL_SEARCH, "1")],
                      paired={k:dict(kept=score[k],gained=0,lost=0) for k in ("first","hit")})
        model = report["trials"][1]["build"]
        cues(report, part, model, fixture)
        for update in (
            lambda t:t["trials"].reverse(),
            lambda t:t["trials"][1]["total"].update(n=248),
            lambda t:t["trials"][1]["domains"]["expense"].update(issued=256),
            lambda t:t["trials"][1]["domains"].pop("expense"),
            lambda t:t["trials"][0]["build"].update(probes=96),
            lambda t:t["trials"][1]["domains"]["health"].update(strictHit=31),
            lambda t:t["trials"][1]["total"].update(p95Ms=401),
            lambda t:t["trials"][1]["vectorSql"].update(unbudgeted=1),
            lambda t:t["trials"][1]["vectorSql"].update(count=0),
            lambda t:t["paired"]["hit"].update(kept=230, gained=10, lost=10),
            lambda t:t["trials"][0].update(model="unknown"),
            lambda t:t["trials"][1]["vectorSql"].update(failures=1),
            lambda t:t["trials"][1].update(sha256="0"*64),
            lambda t:t["paired"]["first"].update(lost=1),
        ):
            changed = deepcopy(report)
            update(changed)
            with self.assertRaises(ValueError):
                cues(changed, part, model, fixture)
