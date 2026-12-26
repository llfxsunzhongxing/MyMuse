"""Loopback restart drill with synthetic data and optional, explicit live expansion."""
import argparse
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time

from serve_capacity import seed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("index", type=Path)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("reports", type=Path)
    parser.add_argument("--seconds", type=int, default=300)
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--external", action="store_true",
                        help="Opt in to sending only synthetic contrast-32 and external-32 questions to DeepSeek")
    args = parser.parse_args()
    api = os.environ.pop("MYMUSE_MEMORY_API_KEY", "")
    if args.external and not api:
        raise ValueError("Expected test API key")
    args.reports.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="muse-drill-") as tmp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        db = Path(tmp) / "cache.db"
        os.environ["MYMUSE_VECTOR_KEY"] = secrets.token_hex(32)
        os.environ["MYMUSE_PERSIST_PAGES"] = "true"
        os.environ["MYMUSE_VECTOR_INDEX"] = str(db)
        seed(args.index, args.corpus, db)
        env = os.environ.copy()
        env.pop("MYMUSE_VECTOR_KEY")
        env["MYMUSE_VECTOR_PAGE_KEY"] = secrets.token_hex(32)
        env["MYMUSE_BENCH_URL"] = f"http://127.0.0.1:{port}"
        env["TMP"] = env["TEMP"] = env["TMPDIR"] = tmp
        cmd = ["node", "--max-old-space-size=768", "--import", "./tests/setup.ts",
               "--experimental-transform-types", "benchmarks/memory-capacity-http.ts",
               str(args.corpus), "--semantic", "--hints",
               "docs/verification/2026-12-21-memory-scale/stability-hints.json"]
        children = []

        def start_server():
            if args.profile:
                with (args.reports / "profile.jsonl").open("ab") as log:
                    server = subprocess.Popen([sys.executable, "-B", str(Path(__file__).with_name(
                        "profile_pages.py")), str(port)], stdout=log)
            else:
                server = subprocess.Popen([sys.executable, "-B", "-m", "uvicorn", "app.main:app",
                                           "--host", "127.0.0.1", "--port", str(port), "--no-access-log"])
            children.append(server)
            for _ in range(300):
                if server.poll() is not None:
                    raise RuntimeError("BGE startup")
                with socket.socket() as probe:
                    probe.settimeout(0.2)
                    if not probe.connect_ex(("127.0.0.1", port)):
                        return server
                time.sleep(0.1)
            raise TimeoutError("BGE startup")

        def client(name, *flags):
            with (args.reports / (name + ".log")).open("wb") as log:
                argv = [*cmd, *flags]
                local = env.copy()
                if name in ("external","contrast"):
                    local["MYMUSE_MEMORY_API_KEY"] = api
                    argv = [*cmd[:-2], "--" + name + "32", "--live-expansion"]
                proc = subprocess.Popen(argv, stdout=log, stderr=log, env=local)
            children.append(proc)
            return proc

        def rows(name):
            return [json.loads(line) for line in (args.reports / (name + ".log")).read_text(
                encoding="utf8", errors="replace").splitlines() if line.startswith("{")]

        try:
            server = start_server()
            cut = client("cut", "--cut-publication").wait(timeout=150)
            assert cut == 71
            [marker] = [r["cut"] for r in rows("cut") if "cut" in r]
            confirmed = marker["acknowledged"]
            assert marker["threshold"] == 128 and 128 <= confirmed < 136
            server.kill()
            server.wait(timeout=10)
            server = start_server()
            resumed = client("resume").wait(timeout=150)
            assert resumed == 0
            resume = next(r for r in rows("resume") if r.get("name") == "initial")
            assert resume["vector"] == 1 and 0 < resume["pages"] <= 512 - confirmed
            # One more eight-page batch may already have reached storage.
            assert 512 - confirmed - resume["pages"] <= 8
            # Reopen the entire disk snapshot concurrently with empty service RAM.
            server.kill()
            server.wait(timeout=10)
            start_server()
            pair = [client("pair" + str(i)) for i in range(2)]
            codes = [p.wait(timeout=180) for p in pair]
            print("pair", codes, flush=True)
            external_code = 0
            if args.external:
                contrast_code = client("contrast").wait(timeout=200)
                print("contrast", contrast_code, flush=True)
                external_code = client("external").wait(timeout=200) or contrast_code
                print("external", external_code, flush=True)
            if args.seconds:
                code = client("soak", "--soak", str(args.seconds)).wait(timeout=args.seconds + 180)
                assert code == 0
            assert codes == [0, 0]
            assert external_code == 0
            for name in ("pair0", "pair1"):
                first = next(r for r in rows(name) if r.get("name") == "initial")
                assert first["pages"] == 0 and first["vector"] == 1
        finally:
            for p in reversed(children):
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=15)


if __name__ == "__main__":
    main()
