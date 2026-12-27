"""Tests use historical public counts and fabricated clocks, never live measurements."""

from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from unittest import TestCase

from million_fixture import MIB
from run_million import PANELS, commands, paths
from verify_million import INDEXED, SCHEMA, WORK, ledger, read_json, verify


def fixture():
    folder = Path(__file__).resolve().parents[2] / "docs/verification/2026-12-26-memory-scale"
    previous = read_json((folder / "retrieval.json").read_bytes())
    trip = next(r for r in previous["trials"] if r["size"] == "1m")
    trip.update(qualityRuns=[4010, 4011], httpRun=4012)
    panels = {}
    for key in PANELS:
        row = next(r for r in previous[key] if r["size"] == "1m" and r.get("phase") != "before")
        panels[key] = {k: v for k, v in row.items() if k not in ("id", "phase")}
    http = datetime.fromisoformat(trip["http"]["at"])
    boot = (http - timedelta(hours=2)).isoformat()
    samples = []

    def snapshot(n):
        return dict(
            boot=boot,
            at=(http + timedelta(seconds=60 * n - 30)).isoformat(),
            limit=2560 * MIB,
            memorySwap=2560 * MIB,
            nanoCpus=4000000000,
            peers=0,
            recommended=2560 * MIB,
            lists=1536,
            indexBytes=1584 * MIB,
            sharedBuffers=256 * MIB,
            cacheBytes=2000 * MIB,
            refaults=10 + n,
            deviceReadBytes=60 * n,
            indexHits=2 * n,
            indexReads=n,
            memoryMaxEvents=n,
            oomKills=0,
            deadlocks=0,
            tempBytes=0,
        )

    for i, key in enumerate(("capacity", *PANELS)):
        samples.append(
            dict(
                stage=key,
                revision=trip["build"]["revision"],
                completed=True,
                before=snapshot(i * 2),
                after=snapshot(i * 2 + 1),
            )
        )
    sql = {
        key: dict(
            count=1200,
            controls=0,
            failures=0,
            cancellations=0,
            unbudgeted=0,
            p50=1.2,
            p95=3.4,
            p99=4.5,
            max=7,
        )
        for key in (*WORK, "resume")
    }
    for key in ("plain", "assisted"):
        sql[key].update(controls=trip[key]["directChecks"], count=1200 + trip[key]["widened"])
    for key in ("clues", "occupied"):
        sql[key]["count"] = 300
    sql["resume"]["count"] = 1
    return {
        "format": SCHEMA,
        "runs": [
            dict(
                first=4010,
                capacity=trip,
                panels=panels,
                sql=sql,
                resources=samples,
                journalDigest="0" * 64,
            )
        ],
    }


class MillionVerification(TestCase):
    def test_only_fresh_full_protocol(self):
        stages = commands(4010)
        self.assertEqual([str(x) for x in stages[0][1:]], ["1m", "4010", "4012"])
        self.assertEqual([x[2] for x in stages[1:]], list(PANELS))
        self.assertNotIn("--rank-diagnostic", str(stages))
        self.assertNotIn("--http-only", str(stages))
        raw, outputs, journal = paths(Path("reports"), 4010)
        self.assertEqual(len(set([*raw, *outputs, journal])), 11)
        for invalid in (998, 9999):
            with self.assertRaises(ValueError):
                paths(Path("reports"), invalid)

    def test_full_counts_and_duplicate_rejection(self):
        doc = fixture()
        self.assertTrue(verify(doc)["accepted"])
        doc["runs"].append(deepcopy(doc["runs"][0]))
        with self.assertRaises(ValueError):
            verify(doc)
        for payload in ('{"count":4,"count":2}', '{"x":NaN}'):
            with self.assertRaises(ValueError):
                read_json(payload)

    def test_indexed_report_keeps_slow_retraction_in_all_25_observations(self):
        doc = fixture()
        doc["format"] = INDEXED
        trial = doc["runs"][0]
        visible = trial["capacity"]["http"]["visible"]
        # A slow final observation is not itself a failed P95. Preserve it.
        visible.update(n=25, p50=13, p95=24, max=5300)
        with self.assertRaises(ValueError):
            verify(doc)
        trial["retraction"] = dict(
            index="memory_chunks_fact_scope",
            bytes=65536,
            estimatedCost=8.45,
            updatesMs=list(range(1, 25)),
            retractMs=5300,
        )
        self.assertTrue(verify(doc)["accepted"])
        for field, value in (
            ("index", "memory_chunks_pkey"),
            ("bytes", 0),
            ("estimatedCost", float("inf")),
            ("retractMs", 1),
            ("updatesMs", [2] * 24),
            ("updatesMs", [1] * 23),
            ("extra", "private"),
        ):
            altered = deepcopy(doc)
            altered["runs"][0]["retraction"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify(altered)
        doc["format"] = SCHEMA
        with self.assertRaises(ValueError):
            verify(doc)

    def test_reject_impossible_timestamps_requests_and_counter_gaps(self):
        for field, value in (("issued", 345), ("paused", 1000), ("issued", True)):
            data = fixture()
            data["runs"][0]["capacity"]["http"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify(data)
        doc = fixture()
        for frame in doc["runs"][0]["resources"]:
            for side in ("before", "after"):
                frame[side]["boot"] = "2099-03-03T00:00:00+00:00"
        with self.assertRaisesRegex(ValueError, "predates"):
            verify(doc)
        doc = fixture()
        for stage in doc["runs"][0]["resources"][1:]:
            for side in ("before", "after"):
                stage[side]["deadlocks"] += 1
        with self.assertRaises(ValueError):
            verify(doc)

    def test_reject_padded_or_cancelled_sql(self):
        for key, field, value in (
            ("plain", "count", 1201),
            ("assisted", "controls", 0),
            ("http", "failures", 1),
            ("dialogue", "cancellations", 1),
            ("occupied", "unbudgeted", 1),
            ("clues", "p99", 0),
            ("resume", "p50", float("inf")),
        ):
            doc = fixture()
            doc["runs"][0]["sql"][key][field] = value
            with self.subTest(key=key, field=field), self.assertRaises(ValueError):
                verify(doc)
        metrics = fixture()["runs"][0]["sql"]["plain"]
        self.assertEqual(ledger(dict(metrics, private="ignored")), metrics)

    def test_reject_quota_drift_restarter_and_partial_runs(self):
        for field, value in (
            ("limit", 1280 * MIB),
            ("memorySwap", 3000 * MIB),
            ("oomKills", 1),
            ("boot", "2024-01-01T00:00:00+00:00"),
            ("indexReads", 0),
            ("indexBytes", 1),
            ("lists", 256),
            ("deadlocks", 1),
            ("peers", 1),
        ):
            doc = fixture()
            doc["runs"][0]["resources"][2]["after"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify(doc)
        for modify in (
            lambda r: r["resources"].pop(),
            lambda r: r["resources"][0].update(completed=False),
            lambda r: r["capacity"]["plain"].update(queryHash="2" * 64),
            lambda r: r["panels"]["dialogue"]["build"].update(revision="1" * 40),
            lambda r: r["panels"]["dialogue"]["totals"].update(unresolved=1),
            lambda r: r["panels"]["dialogue"].update(restarted=0),
            lambda r: r["capacity"]["http"]["concurrency8"].update(n=143),
        ):
            doc = fixture()
            modify(doc["runs"][0])
            with self.assertRaises(ValueError):
                verify(doc)
