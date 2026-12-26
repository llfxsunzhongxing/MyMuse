"""Selected failure cases for offline report verification."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from score_restart import summarize_phase
from verify_followup import billing, drain_breakdown, read_current, upper_bound, resources


class SummaryTests(unittest.TestCase):
    def test_duplicate_or_non_finite_metrics_are_never_accepted(self):
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            for bad in ('"x":1,"x":0', '"x":1e900', '"x":-Infinity', '"x":NaN'):
                (folder / "run.json").write_text('{"format":"mymuse.followup.v1",' + bad + '}',
                                                 encoding="utf-8")
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    read_current(folder, "run.json")

    def test_first_rank_bound_counts_shared_keys(self):
        a = dict(repetitions=4, topFrequency=2, contexts=2)
        b = dict(repetitions=1, topFrequency=1, contexts=1)
        summary = dict(distribution=[a,b], contexts=3, questions=9, top1UpperBound=5)
        self.assertEqual(upper_bound(summary, 9), 5)
        with self.assertRaisesRegex(ValueError, "first-rank"):
            upper_bound(dict(summary, top1UpperBound=3), 9)
        with self.assertRaisesRegex(ValueError, "frequencies"):
            upper_bound(dict(summary, distribution=[a,a]), 9)

    def test_unscored_development_and_retry_costs_cannot_be_dropped(self):
        rows = []
        scores = {}
        for i, size in ((823, 30), (826, 300), (834, 50)):
            sha = f"{i:064x}"
            if size == 300:
                scores[i] = dict(responses=[dict(sha256=sha)])
            cost = dict(requests=size + 1, retries=1, pricePerMillion=dict(cache=.04, prompt=2,
                        generation=8), tokens=dict(prompt=5, cache=3, generation=2),
                        peakCny=.00002012, attemptStatus=dict(verified=size, invalid=1),
                        models=dict(provider=size))
            rows.append(dict(id=i, sha256=sha, bill=cost))
        self.assertEqual(billing(rows, scores)["requests"], 383)
        with self.assertRaises(ValueError):
            billing(rows[1:], scores)
        rows[-1]["bill"]["tokens"]["cache"] = 12
        with self.assertRaisesRegex(ValueError, "Billing"):
            billing(rows, scores)

    def test_queue_drain_is_per_scope_and_excludes_task_cas(self):
        times = dict(count=100, meanMs=45.1, p50Ms=20, p95Ms=50, p99Ms=90, maxMs=2200)
        cell = dict(scenario="hotspot", writes=180, taskAttempts=40, taskAccepted=36,
                    factsAccepted=120, scopeDrainDelay=times)
        drain_breakdown(cell)
        drain_breakdown(dict(cell, scopeDrainDelay=dict(times, count=99, p99Ms=None)))
        for patch in (dict(taskAttempts=35), dict(taskAttempts=61), dict(scenario="dailyMixed")):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                drain_breakdown(dict(cell, **patch))
        for changes in (dict(count=0), dict(count=121), dict(count=99), dict(p99Ms=0),
                        dict(p99Ms=None), dict(p95Ms=12), dict(meanMs=2201)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                drain_breakdown(dict(cell, scopeDrainDelay=dict(times, **changes)))

    def test_rates_and_lock_samples_have_measured_denominators(self):
        cell = dict(requests=30011, factsAccepted=380, taskAccepted=20, throughputPerSecond=100.03,
                    measurement=dict(samples=29, drainTicks=1, sampledMs=300020),
                    usage=dict(rssMiB=dict(min=76, max=123, last=112),
                               heapUsedMiB=dict(max=44, last=30)),
                    storage=dict(lockSamples=30, samplesWithWait=2, maxConcurrentLockWaiters=1,
                                 bytesDelta=-4096, hitRate=.95, hits=950, reads=50,
                                 inserts=130, updates=690, deletes=180, tuplesPerAcceptedWrite=2.5))
        resources(cell)
        for k, x in (("lockSamples", 31), ("maxConcurrentLockWaiters", 0), ("hitRate", .98),
                     ("tuplesPerAcceptedWrite", 2.3)):
            with self.subTest(k=k), self.assertRaisesRegex(ValueError, "Storage"):
                resources(dict(cell, storage=dict(cell["storage"], **{k:x})))
        with self.assertRaisesRegex(ValueError, "rate"):
            resources(dict(cell, throughputPerSecond=100.04))


    def test_full_ranking_and_missing_expansions_use_different_counts(self):
        trial = dict(name="semantic", n=3, concurrency=1, hit=2, used=2, vector=3,
                     p50=75, p95=150, max=150, elapsed=270, pages=0, encoded=0, nodePeakMB=901,
                     providerAttempts=3, missingExpansion=[0], top1=1, wrongFirst=2, clarify=[1],
                     ranks=[1,3,0], distractors=[0,2,1],
                     stages=dict(expand=dict(n=3, sum=60, p95=40, max=40)))
        result = summarize_phase(trial, True)
        self.assertEqual([result[k] for k in ("attempts","unavailable","distractorAhead",
                                             "uncertainPair","top1")], [3,1,2,1,1])
        for altered in (dict(ranks=[1,3,9]), dict(top1=2), dict(wrongFirst=1),
                        dict(missingExpansion=[]), dict(clarify=[1,1])):
            with self.subTest(change=altered), self.assertRaises(ValueError):
                summarize_phase({**trial, **altered}, True)
        with self.assertRaisesRegex(ValueError, "Provider"):
            summarize_phase(trial, False)
