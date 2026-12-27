import copy
from unittest import TestCase

from prepare_stale import text_groups
from score_stale import inspect, PANELS


class PairedBlindTests(TestCase):
    def test_groups_merge_transitive_cross_field_near_copies(self):
        base = "A quiet summer morning in a mountain town with an old barn"
        rows = [
            dict(uid="a", M_old=base, M_new="Basket weaving"),
            dict(uid="b", M_old="a trip to the observatory", M_new=base+"!"),
            dict(uid="c", M_old="A trip to the observatory.", M_new="Windy spring"),
            dict(uid="d", M_old="autumn sales", M_new="Winter market"),
        ]
        groups = text_groups(rows)
        self.assertEqual(groups["a"], groups["c"])
        self.assertNotEqual(groups["a"], groups["d"])

    def setUp(self):
        spec = self.spec = PANELS["development"]
        n = spec["count"]
        self.labels = [dict(uidHash=f"{i:064x}", slot=i % 2, family=i // 2,
                            stratum="T1" if i < n // 2 else "T2") for i in range(n)]
        head = dict(split="development", n=n, model="deepseek-chat", inputs=spec["inputs"],
                    build="0"*40, provider="1"*64, judge="2"*64)
        attempts = [dict(status="verified", request="b"*64, model="deepseek-flash",
                         usage=dict(prompt=10, cache=6, generation=3))]
        rows = [dict(id=i, elapsed=123, attempts=copy.deepcopy(attempts),
                     decisions=["uncertain","compatible"][::(-1)**(i % 2)])
                for i in range(n)]
        tail = dict(done=n, failed=0, completed=n, calls=n, statuses={"verified": n},
                    usage=dict(prompt=10*n, cache=6*n, generation=3*n))
        self.log = [head, *reversed(rows), tail]

    def test_order_check_separates_retries_and_maps_back_to_stable_slots(self):
        from score_order import DESIGNS, evaluate

        logs = [copy.deepcopy(self.log) for _ in DESIGNS]
        for name, group in zip(DESIGNS, logs, strict=True):
            group[0].update(orderCheck=name, jobs=1)
        for row in logs[2][1:-1]:
            row["attempts"][0]["request"] = "c"*64
        logs[2][1:-1] = reversed(logs[2][1:-1])
        logs[2][1]["decisions"][0] = "conflict"
        logs[2][2]["decisions"][1] = "compatible"
        result = evaluate(logs, self.labels)
        self.assertEqual(result["repeat"]["exactPair"], 100)
        self.assertEqual(result["reverse"]["exactPair"], 98)
        self.assertEqual(result["reverse"]["bothPaired"], 99)
        self.assertEqual(result["reverse"]["sameReviewDecision"], 99)
        self.assertEqual(result["reverse"]["sameDecoyLabel"], 100)
        from verify_recall import check_order
        result["logs"] = [s*64 for s in ("0", "1", "2")]
        check_order(result, "2"*64, set())
        with self.assertRaises(ValueError):
            check_order(result, "2"*64, {"0"*64})
        for change in (
            lambda x: x.update(inputs=PANELS["holdout"]["inputs"]),
            lambda x: x["logs"].append("0"*64),
            lambda x: x["repeat"].update(comparable=99),
            lambda x: x["reverse"].update(exactPair=99),
            lambda x: x["reverse"].update(bothPaired=100),
            lambda x: x["runs"]["repeat"]["diagnostics"].update(completed=98),
            lambda x: x["runs"]["reverse"]["diagnostics"]["status"].update(verified=99),
        ):
            invalid = copy.deepcopy(result)
            change(invalid)
            with self.assertRaises(ValueError):
                check_order(invalid, "2"*64, set())
        for change in (
            lambda x: x[2][0].update(split="holdout"),
            lambda x: x[0][0].update(jobs=2),
            lambda x: x[0][0].update(build="d"*40),
            lambda x: x[2][1]["attempts"][0].update(request="b"*64),
            lambda x: x[1][1]["attempts"][0].update(request="a"*64),
            lambda x: x.reverse(),
            lambda x: x.pop(0),
        ):
            wrong = copy.deepcopy(logs)
            change(wrong)
            with self.assertRaises(ValueError):
                evaluate(wrong, self.labels)

    def test_notices_do_not_imply_confirmed_conflict(self):
        self.log[2]["decisions"] = ["conflict", "uncertain"]
        total = inspect(self.log, self.labels, self.spec)["total"]
        self.assertEqual((total["flagged"], total["paired"], total["pairedFamilies"]),
                         (100, 99, 49))
        self.assertEqual(total["changed"]["conflict"], 1)

    def test_unavailable_never_counts_as_correct(self):
        row = self.log[1]
        row["attempts"][0]["status"] = "invalid"
        row["decisions"] = ["unavailable", "unavailable"]
        self.log[-1].update(failed=1, statuses=dict(invalid=1, verified=99))
        total = inspect(self.log, self.labels, self.spec)["total"]
        self.assertEqual(total["n"], 100)
        self.assertEqual(total["flagged"], 99)
        self.assertEqual(total["decoy"]["compatible"], 99)

    def test_substitution_and_rescoring_tampering_fail(self):
        for action in (
            lambda log: log[0].update(split="validation"),
            lambda log: log[1].update(id=log[2]["id"]),
            lambda log: log[1].update(decisions=["compatible", "unavailable"]),
            lambda log: log[-1].update(calls=102),
            lambda log: log[1]["attempts"][0]["usage"].update(cache=11),
            lambda log: log[1]["attempts"].append(log[1]["attempts"][0]),
            lambda log: log.pop(1),
        ):
            rows = copy.deepcopy(self.log)
            action(rows)
            with self.assertRaises(ValueError):
                inspect(rows, self.labels, self.spec)

    def test_conflict_counts_do_not_credit_uncertainty_as_explicit_conflict(self):
        from score_conflict_panels import check_pair
        changed = dict(conflict=1, uncertain=2, compatible=1, unavailable=0)
        decoy = dict(conflict=0, uncertain=1, compatible=3, unavailable=0)
        result = dict(n=4, families=3, changed=changed, decoy=decoy, flagged=3, paired=2, pairedFamilies=1)
        check_pair(result, 4)
        for edit in (dict(paired=4), dict(paired=1), dict(pairedFamilies=3), dict(flagged=1),
                     dict(changed=dict(changed, conflict=-1, uncertain=4))):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                check_pair({**result, **edit}, 4)
