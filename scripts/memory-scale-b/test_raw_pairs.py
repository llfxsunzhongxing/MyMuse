from unittest import TestCase

from score_cues import inspect, PINS, result
from score_raw_pairs import check_item, transitions


class RawPairTests(TestCase):
    def test_choices_are_not_direct_answers(self):
        sample = dict(category="long-tail", positive=True, abstained=True, clarify=True,
                      withheld=True, strict=0, direct=0, choices=2, full=True)
        check_item(sample)
        new = {**sample, "choices": 1}
        changes = transitions([sample], [new])
        self.assertEqual(changes["choices"]["first"]["gained"], 1)
        self.assertEqual(changes["direct"]["first"]["gained"], 0)
        for diff in (dict(choices=9), dict(strict=1), dict(direct=2),
                     dict(withheld=False), dict(clarify=False),
                     dict(category="no-answer", positive=False)):
            with self.assertRaises(ValueError):
                check_item({**sample, **diff})

    def test_author_failure_and_hidden_confirmation(self):
        part = "development"
        n = PINS[part]["n"]
        questions = [dict(id=i, question="Q" if i else None) for i in range(n)]
        targets = [dict(key=f"k{i}") for i in range(n)]
        rows = [dict(stage="prediction", id=i, keys=[f"k{i}"], uncertain=[], elapsed=3, freeMiB=1024,
                     clarify=i == 1) for i in range(n)]
        rows[0] = dict(stage="invalid-question", id=0)
        log = [dict(stage="start", part=part, facts=1_000_000,
                    n=n, questions=PINS[part]["issues"][-1], labels=PINS[part]["labels"],
                    runner="a"*64, build=dict(revision="1"*40, searchHash="f"*64)),
               *rows, dict(stage="end", part=part, targets=n, verified=n,
                   vectorSql=dict(count=n-1, p50=1,p95=2,p99=2,max=3,
                                  failures=0,cancellations=0,controls=0,unbudgeted=0))]
        def run():
            return result(inspect(log, questions, [{**x,"domain":"demo"} for x in targets], part))
        data = run()
        self.assertEqual((data["issued"], data["first"], data["strictFirst"], data["n"]),
                         (n-1, n-1, n-2, n))
        for bad in (dict(id=0), dict(keys=["k1", "k1"]), dict(elapsed=float("nan")),
                    dict(uncertain=["k1"], clarify=False)):
            log[2] = {**rows[1], **bad}
            with self.assertRaises(ValueError):
                run()
        log[2] = rows[1]
        log[-1]["vectorSql"]["cancellations"] = 1
        with self.assertRaises(ValueError):
            run()
        log[-1]["vectorSql"]["cancellations"] = 0
        log[-1]["verified"] -= 1
        with self.assertRaises(ValueError):
            run()
