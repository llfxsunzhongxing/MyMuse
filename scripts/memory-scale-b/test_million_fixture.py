import unittest
from unittest.mock import patch

import million_fixture as fixture

CID = "4" * 64
MIB = fixture.MIB
LIMIT = 1280 * MIB
TARGET = 2560 * MIB
STAMP = "2026-12-27 00:00:00+00"
PORTS = '{"5432/tcp":[{"HostIp":"127.0.0.1","HostPort":"25489"}]}'


def inspect_line(limit=LIMIT):
    return "|".join(
        [
            CID,
            "true",
            "false",
            str(limit),
            str(limit),
            "4000000000",
            PORTS,
            "mymuse_accept_pg434:/var/lib/postgresql/data;",
            "pgvector/pgvector:pg16",
        ]
    )


def pg_line():
    return f"mymuse_capacity1m|160015|0.8.7|268435456|1661198336|t|t|ivfflat|1536|t|0|{STAMP}"


class FixtureChecks(unittest.TestCase):
    def test_size_rounds_up_with_reserve(self):
        self.assertEqual(fixture.budget(1661198336, 256 * MIB), TARGET)
        self.assertEqual(fixture.budget(1536 * MIB, 256 * MIB), 2304 * MIB)
        self.assertEqual(fixture.budget(1536 * MIB + 1, 256 * MIB), TARGET)
        for bad in (-1, 0, True, 1.2):
            with self.assertRaises(ValueError):
                fixture.budget(bad, 256 * MIB)

    def test_fit_only_changes_dedicated_memory_and_preserves_swap_policy(self):
        with patch.object(
            fixture,
            "run",
            side_effect=[
                inspect_line(),
                pg_line(),
                "MemAvailable: 3300000 kB",
                inspect_line(),
                CID,
                inspect_line(TARGET),
                pg_line(),
            ],
        ) as docker:
            before, after = fixture.fit()
            self.assertEqual(before["limit"], LIMIT)
            self.assertEqual(after["limit"], TARGET)
            updates = [c.args for c in docker.call_args_list if c.args[0] == "update"]
            self.assertEqual(
                updates, [("update", "--memory", str(TARGET), "--memory-swap", str(TARGET), CID)]
            )

    def test_repeated_fit_does_not_shrink_or_touch_unlimited_containers(self):
        for limit in (TARGET, 3072 * MIB, 0):
            with patch.object(
                fixture, "run", side_effect=[inspect_line(limit), pg_line()]
            ) as docker:
                a, b = fixture.fit()
                self.assertEqual(a, b)
                self.assertNotIn("update", [c.args[0] for c in docker.call_args_list])

    def test_reject_wrong_container_and_busy_or_unrecognized_server(self):
        line = inspect_line()
        db = pg_line()
        for scripts in (
            [line.replace("127.0.0.1", "0.0.0.0")],
            [line.replace("25489", "55489")],
            [line.replace("mymuse_accept_pg434", "mymuse_daily")],
            [line.replace("|true|", "|false|")],
            [line.replace(str(LIMIT), str(TARGET), 1), db],
            [line, db.replace("mymuse_capacity1m", "mymuse_capacity100k")],
            [line, db.replace("1536", "256")],
            [line, db.replace("|t|0|", "|t|2|")],
            [line, db.replace("1661198336", "6000000000")],
            [line, db, "MemAvailable: 1400000 kB"],
            [line, db, "MemAvailable: 4300000 kB", line.replace(CID, "b" * 64)],
        ):
            with (
                self.subTest(scripts=scripts),
                patch.object(fixture, "run", side_effect=scripts) as docker,
            ):
                with self.assertRaises(ValueError):
                    fixture.fit()
                self.assertNotIn("update", [c.args[0] for c in docker.call_args_list])

    def test_failed_update_does_not_pass_as_success(self):
        for limit, boot in ((LIMIT, STAMP), (TARGET, "new")):
            with patch.object(
                fixture,
                "run",
                side_effect=[
                    inspect_line(),
                    pg_line(),
                    "MemAvailable: 4300000 kB",
                    inspect_line(),
                    CID,
                    inspect_line(limit),
                    pg_line().replace(STAMP, boot),
                ],
            ):
                with self.assertRaises(ValueError):
                    fixture.fit()

    def test_counts_files_without_shared_buffers_and_sums_io_devices(self):
        with patch.object(
            fixture,
            "run",
            side_effect=[
                inspect_line(),
                pg_line(),
                "max 4\noom_kill 0\nfile 4000\nshmem 3000\nworkingset_refault_file 8",
                "8:64 rbytes=512 wbytes=8\n8:32 rbytes=1024 wbytes=9",
                "21|50|1000|0",
            ],
        ):
            sample = fixture.snapshot()
            self.assertEqual(
                (sample["cacheBytes"], sample["refaults"], sample["deviceReadBytes"]),
                (1000, 8, 1536),
            )
            self.assertEqual((sample["indexHits"], sample["indexReads"]), (21, 50))
            self.assertNotIn(CID, str(sample))


class ProfileChecks(unittest.TestCase):
    def test_explain_requires_ordered_passes_and_counts_cancellations(self):
        from measure_ivf import BGE, summary

        probes = [
            dict(stage="query", slot=j, **{"pass": i}, ms=100 + j, readMs=75, blocks=32, temp=0)
            for i in range(4)
            for j in range(49)
        ]
        rows = [
            dict(
                stage="start",
                size=49,
                statement="b" * 64,
                model=BGE,
                cohort="c" * 64,
                revision="a" * 40,
                source="4" * 64,
            ),
            *probes,
            {"stage": "end"},
        ]
        first = summary(rows)["first"]
        self.assertEqual(
            (first["n"], first["cancelled"], first["p95"], first["readMs"]), (49, 0, 146, 3675)
        )
        probes[100].update(cancelled=True)
        repeated = summary(rows)["repeat"]
        self.assertEqual((repeated["n"], repeated["cancelled"], repeated["reads"]), (147, 1, 4672))
        for wrong in (rows[0:3] + rows[4:], rows[:4] + rows[3:], rows[:-1]):
            with self.assertRaises(ValueError):
                summary(wrong)
        probes[0]["readMs"] = 150
        with self.assertRaises(ValueError):
            summary(rows)
