"""Synthetic counter pairs for the offline comparison checks."""

from copy import deepcopy
from datetime import datetime, timedelta
from unittest import TestCase

from million_fixture import MIB
from test_verify_million import fixture
from verify_million_comparison import SCHEMA, compare


def example():
    accepted = fixture()
    trial = accepted["runs"][0]
    control = deepcopy(trial["capacity"])
    control.update(qualityRuns=[4000, 4001], httpRun=4002, sourceDigests=[s * 64 for s in "abc"])
    control["build"]["revision"] = "d" * 40
    start = trial["resources"][0]["before"]
    when = datetime.fromisoformat(start["at"]) - timedelta(minutes=5)
    control["http"]["at"] = when.isoformat()

    def probe(i):
        limit = (1280 if i == 0 else 2560) * MIB
        data = dict(start, limit=limit, memorySwap=limit, cacheBytes=900 * MIB, indexReads=50)

        def point(offset):
            return dict(data, at=(when + timedelta(minutes=2 * i + offset)).isoformat())

        values = dict(
            cancelled=0, reads=32000, temp=0, p50=10, p95=40, max=55, elapsedMs=900, readMs=100
        )
        return dict(
            id=4110 + i,
            before=point(1),
            after=point(2),
            query=dict(
                model=control["bge"],
                revision=trial["capacity"]["build"]["revision"],
                source=control["plain"]["queryHash"],
                statement="e" * 64,
                cohort="c" * 64,
                sha256=str(i) * 64,
                first=dict(values, n=49),
                repeat=dict(values, n=147, elapsedMs=2700),
            ),
        )

    return dict(format=SCHEMA, control=control, probes=[probe(0), probe(1)]), accepted


class ComparisonChecks(TestCase):
    def test_accept_matching_controls_even_if_timings_have_not_improved(self):
        control, accepted = example()
        self.assertEqual(compare(control)["matchedTrials"], 0)
        self.assertEqual(compare(control, accepted)["matchedTrials"], 1)

    def test_keep_cohort_sql_and_environment_matched(self):
        for change in (
            lambda p: p["query"].update(cohort="0" * 64),
            lambda p: p["query"].update(statement="1" * 64),
            lambda p: p["query"].update(sha256="0" * 64),
            lambda p: p["query"]["first"].update(n=48),
            lambda p: p["query"]["repeat"].update(cancelled=1),
            lambda p: p["after"].update(indexReads=0),
            lambda p: p["before"].update(memorySwap=0),
            lambda p: p["before"].update(peers=1),
            lambda p: p["after"].update(at=p["before"]["at"]),
            lambda p: p["after"].update(boot="2024-01-01T00:00:00+00:00"),
            lambda p: p["after"].update(private="omit"),
        ):
            control, accepted = example()
            change(control["probes"][1])
            with self.subTest(line=change.__code__.co_firstlineno), self.assertRaises(ValueError):
                compare(control, accepted)

    def test_reject_reused_control_logs_and_source_changes(self):
        for change in (
            lambda c, a: c["build"].update(searchHash="1" * 64),
            lambda c, a: c.update(sourceDigests=a["sourceDigests"]),
            lambda c, a: c.update(qualityRuns=[4010, 4011], httpRun=4012),
            lambda c, a: c["plain"].update(recall10=0),
        ):
            control, accepted = example()
            change(control["control"], accepted["runs"][0]["capacity"])
            with self.subTest(line=change.__code__.co_firstlineno), self.assertRaises(ValueError):
                compare(control, accepted)
