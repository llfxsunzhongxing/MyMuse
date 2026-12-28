from pathlib import Path
import unittest
from unittest.mock import patch

import restart_probe


class RestartGuard(unittest.TestCase):
    def test_never_restart_on_busy_or_different_boot(self):
        expected = "2026-12-28T03:40:48+00:00"
        for boot, peers in [(expected, 1), ("2026-12-28T03:40:49+00:00", 0)]:
            with (patch.object(restart_probe, "capture", side_effect=["a"*40, ""]),
                  patch.object(restart_probe, "make_env", return_value={}),
                  patch.object(restart_probe, "profile", return_value=("fixture", dict(boot=boot, peers=peers))),
                  patch.object(restart_probe, "query") as query,
                  patch.object(restart_probe.subprocess, "run") as restart):
                with self.assertRaisesRegex(ValueError, "Unexpected boot"):
                    restart_probe.measure(5903, Path.cwd(), expected)
                query.assert_not_called()
                restart.assert_not_called()
