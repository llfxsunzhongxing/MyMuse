"""Run a synthetic PostgreSQL round with a dedicated, loopback-only embedding service."""
import argparse
import os
import socket
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path


def run(client, log):
    with closing(socket.socket()) as handle:
        handle.bind(("127.0.0.1", 0))
        port = handle.getsockname()[1]
    env = {k: v for k, v in os.environ.items() if not (
        k.startswith("PG") or "API_KEY" in k or k in {
            "MYMUSE_TEST_PG", "MYMUSE_CAPACITY_PG", "DATABASE_URL", "MYMUSE_VECTOR_INDEX", "MYMUSE_VECTOR_KEY"
        })}
    server = subprocess.Popen([sys.executable, "-B", "-m", "uvicorn", "app.main:app",
                               "--host", "127.0.0.1", "--port", str(port), "--no-access-log"],
                              env=env)
    try:
        for _ in range(300):
            if server.poll() is not None:
                raise RuntimeError("BGE failed to boot")
            with closing(socket.socket()) as probe:
                probe.settimeout(.25)
                if not probe.connect_ex(("127.0.0.1", port)):
                    break
            time.sleep(.1)
        else:
            raise TimeoutError("BGE did not start")
        child = {k:v for k,v in os.environ.items() if "API_KEY" not in k
                 and not k.startswith(("GOOGLE_", "EXPO_", "DEEPSEEK_"))}
        child["MYMUSE_BENCH_URL"] = f"http://127.0.0.1:{port}"
        with log.open("xb") as output:
            return subprocess.call(["node", "--import", "./tests/setup.ts",
                                    "--experimental-transform-types", *client],
                                   env=child, stdout=output, stderr=subprocess.STDOUT)
    finally:
        server.terminate()
        server.wait(timeout=20)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("log", type=Path)
    parser.add_argument("client", nargs=argparse.REMAINDER)
    options = parser.parse_args()
    if not options.client:
        parser.error("A benchmark script is required")
    sys.exit(run(options.client, options.log))
