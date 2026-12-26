"""Selected failure cases for offline report verification."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from verify_followup import billing, read_current, upper_bound, resources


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
