"""Inject process and database faults into dedicated local MyMuse services."""

import argparse
import json
import os
import platform
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path

PG = "mymuse-laptop-eval-pg"
INFRA = "mymuse-laptop-eval-infra"
INFRA_URL = "http://127.0.0.1:48899"
PG_URL = "postgresql://postgres@127.0.0.1:54892/mymuse_laptop"
ROOT = Path(__file__).resolve().parents[1]


def request(base, path, body=None, *, token=None, timeout=5):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    if token:
        headers["Authorization"] = "Bearer " + token
    with urllib.request.urlopen(
        urllib.request.Request(base + path, data, headers), timeout=timeout
    ) as response:
        return json.load(response)


def wait(check, seconds=20):
    deadline = time.monotonic() + seconds
    failure = None
    while time.monotonic() < deadline:
        try:
            return check()
        except OSError as error:
            failure = error
            time.sleep(0.3)
    raise RuntimeError(f"timed out waiting for service readiness ({failure})") from failure


def local_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def docker(*args):
    return subprocess.check_output(
        ["docker", *args], text=True, encoding="utf-8", stderr=subprocess.STDOUT, timeout=25
    ).strip()


def stop_process(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        result = subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            capture_output=True, timeout=10, check=False
        )
        if result.returncode and process.poll() is None:
            process.kill()
    else:
        process.kill()
    process.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--skip-vm", action="store_true")
    selection.add_argument("--vm-only", action="store_true")
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)

    bff_port, core_port = local_port(), local_port()
    api, core = (f"http://127.0.0.1:{port}" for port in (bff_port, core_port))
    timestamp = datetime.now(timezone.utc).isoformat()
    run_id = uuid.uuid4().hex[:12]
    agent_id = "fault-" + run_id
    results = []
    number = 0

    with ExitStack() as cleanup:
        def spawn(log, argv, env, cwd=ROOT):
            nonlocal number
            number += 1
            stream = cleanup.enter_context(
                (args.output.parent / f"{run_id}-{number}-{log}.log").open("wb")
            )
            process = subprocess.Popen(argv, cwd=cwd, env=env, stdout=stream, stderr=stream)
            cleanup.callback(stop_process, process)
            return process

        def record(fault, number, test):
            started = time.monotonic()
            try:
                details = test()
                result = {"pass": True, "details": details}
            except Exception as error:
                result = {"pass": False, "error": str(error).splitlines()[0]}
            results.append({
                "fault": fault, "matrixId": number, **result,
                "durationMs": round((time.monotonic() - started) * 1000),
            })
            print(f"{fault}: {'pass' if result['pass'] else 'fail'}", flush=True)

        core_env = {
            **os.environ, "MYMUSE_POLICY_VERSION": "fault-test-sidecar",
            "OTEL_EXPORTER_OTLP_ENDPOINT": "",
        }
        bff_env = {
            **os.environ,
            "HOST": "127.0.0.1", "PORT": str(bff_port), "PUBLIC_API_URL": api,
            "WORKSPACE_MODE": "sample", "AGENT_BACKEND": "sample",
            "TASK_WORKER_ENABLED": "false", "DATABASE_URL": PG_URL,
            "DATA_DIR": str(args.output.parent / run_id),
            "AGENT_CORE_URL": core, "MYMUSE_POLICY_VERSION": "fault-test-fallback",
            "INFRA_SERVICE_URL": "", "MACHINE_PROVIDER": "fake",
            "GOOGLE_CLIENT_ID": "", "GOOGLE_CLIENT_SECRET": "",
            "JEV_MODE": "off", "OTEL_EXPORTER_OTLP_ENDPOINT": "",
        }

        def start_bff():
            process = spawn("bff", ["node", "--import", "tsx", "apps/server/src/index.ts"], bff_env)
            wait(lambda: request(api, "/api/health"))
            return process

        def start_core():
            process = spawn(
                "python",
                [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1",
                 "--port", str(core_port)],
                core_env, ROOT / "services/agent_core",
            )
            wait(lambda: request(core, "/health"))
            return process

        core_process, bff_process = start_core(), start_bff()
        bearer = request(api, "/api/session", {})["token"]
        marker = "Laptop fault " + run_id
        thread = request(api, "/api/chat/threads", {"name": marker}, token=bearer)
        path = "/api/chat/threads/" + thread["id"]

        def bff_restart():
            nonlocal bearer, bff_process
            old = bff_process.pid
            stop_process(bff_process)
            try:
                request(api, "/api/health", timeout=1)
            except OSError:
                pass
            else:
                raise AssertionError("BFF still serves after fault")
            bff_process = start_bff()
            bearer = request(api, "/api/session", {})["token"]
            assert request(api, path, token=bearer)["name"] == marker
            return {"oldPid": old, "newPid": bff_process.pid, "persistedThread": thread["id"]}

        def core_restart():
            nonlocal core_process

            def risk(expected):
                case = {
                    "agentId": "default", "action": "browser.read",
                    "resource": "https://example.com", "readOnly": True,
                    "actor": {"spiffeId": "spiffe://mymuse.local/agent/default", "origin": "agent",
                              "humanRequestId": "fault-" + run_id},
                    "traceId": uuid.uuid4().hex,
                }
                decision = request(api, "/api/security/risk", case, token=bearer, timeout=12)
                assert decision["decision"] == "allow", decision["decision"]
                assert decision["policyVersion"] == expected, decision["policyVersion"]
                return decision["policyVersion"]

            before = risk("fault-test-sidecar")
            old = core_process.pid
            stop_process(core_process)
            fallback = risk("fault-test-fallback")
            core_process = start_core()
            after = risk("fault-test-sidecar")
            return {"oldPid": old, "newPid": core_process.pid, "policyVersions": [before, fallback, after]}

        def database_outage():
            original = request(api, path, token=bearer)["name"]
            docker("pause", PG)
            try:
                try:
                    request(api, path, token=bearer, timeout=2)
                except urllib.error.HTTPError as error:
                    assert error.code >= 500, error.code
                    interruption = f"HTTP {error.code}"
                except TimeoutError:
                    interruption = "client deadline elapsed"
                else:
                    raise AssertionError("a database-backed read succeeded during pause")
            finally:
                docker("unpause", PG)
            assert wait(lambda: request(api, path, token=bearer))["name"] == original
            return {"injected": "PostgreSQL container paused", "interruption": interruption,
                    "readAfterResume": True}

        def machine(action, body=None):
            return request(INFRA_URL, f"/v1/machines/{agent_id}/{action}", body or {}, timeout=35)

        def read_guest():
            response = machine("exec", {
                "command": "cat /proc/sys/kernel/random/boot_id; cat /dev/shm/laptop-eval",
                "timeoutMs": 5000,
            })
            assert response.get("exitCode") == 0, response
            return response["output"].splitlines()

        def go_restart():
            assert wait(lambda: request(INFRA_URL, "/health"))["provider"] == "cloud-hypervisor"
            assert machine("start")["status"] == "running"
            def stop_guest():
                try:
                    machine("stop")
                except OSError as error:
                    print(f"Guest cleanup failed: {error}", file=sys.stderr)
            cleanup.callback(stop_guest)
            marker_result = wait(lambda: machine("exec", {
                "command": "printf ready > /dev/shm/laptop-eval", "timeoutMs": 5000,
            }))
            assert marker_result.get("exitCode") == 0, marker_result
            original = read_guest()
            vmm_pid = machine("status")["pid"]
            assert vmm_pid > 0
            assert len(original) == 2 and original[1] == "ready", original
            old = docker("exec", INFRA, "cat", "/vm/faults/infra.pid")
            docker("exec", INFRA, "sh", "-c", 'kill -KILL "$(cat /vm/faults/infra.pid)"')
            try:
                request(INFRA_URL, "/health", timeout=1)
            except OSError:
                pass
            else:
                raise AssertionError("Go Infra still serves after fault")
            docker("exec", "-d", INFRA, "sh", "-c",
                   'echo $$ > /vm/faults/infra.pid; export MYMUSE_ENCRYPTION_KEY=$(cat /run/mymuse-fault.key); exec /assets/mymuse-infra > /vm/faults/infra.log 2>&1')
            wait(lambda: request(INFRA_URL, "/health"))
            current = docker("exec", INFRA, "cat", "/vm/faults/infra.pid")
            assert old != current and read_guest() == original
            assert machine("status")["pid"] == vmm_pid
            return {"oldPid": int(old), "newPid": int(current), "vmmPid": vmm_pid,
                    "guestBootIdPreserved": True, "guestRAMMarkerPreserved": True}

        def snapshot_interruption():
            original = read_guest()
            count = machine("status")["snapshotCount"]
            path = f"/vm/faults/cloud-hypervisor/{agent_id}/snapshots"
            url = f"{INFRA_URL}/v1/machines/{agent_id}/snapshot"
            script = """
curl -sS --max-time 8 -o /dev/null -H 'Content-Type: application/json' -d '{}' "$1" &
client=$!
trap 'kill "$client" 2>/dev/null || true' EXIT
for i in $(seq 1 300); do
    kill -0 "$client" 2>/dev/null || exit 1
    for stage in "$2"/.staging-*; do
        if test -d "$stage"; then
            kill "$client"
            wait "$client" 2>/dev/null || true
            printf 'snapshot staging observed before client disconnect'
            exit 0
        fi
    done
    sleep .01
done
exit 1
"""
            observed = docker("exec", INFRA, "sh", "-c", script, "lab", url, path)
            assert "staging observed" in observed, observed
            assert read_guest() == original
            assert machine("status")["snapshotCount"] == count
            retry = machine("snapshot")
            assert retry["id"] and machine("status")["snapshotCount"] == count + 1
            assert read_guest() == original
            return {"stagingObserved": True, "canceledSnapshotCommitted": False,
                    "guestContinued": True, "newSnapshotSucceeded": True}

        if not args.vm_only:
            record("BFF process forced restart", 2, bff_restart)
            record("Python Agent Core forced restart", 4, core_restart)
            record("PostgreSQL service interruption", 6, database_outage)
        if not args.skip_vm:
            record("Go Infra forced restart with live VMM", 3, go_restart)
            record("Snapshot request interrupted after staging began", 12, snapshot_interruption)

    passed = sum(item["pass"] for item in results)
    report = {
        "kind": "isolated-laptop-fault-injection", "startedAt": timestamp, "runId": run_id,
        "provider": "real BFF, Python, PostgreSQL and Cloud Hypervisor (when enabled)",
        "environment": {"host": platform.platform(), "python": platform.python_version(),
                        "postgresql": "16-alpine", "hypervisor": "v55.0 inside WSL2/KVM"},
        "samples": len(results), "numerator": passed, "denominator": len(results),
        "command": "python benchmarks/laptop-faults.py <report.json>",
        "limitations": ["One sample per selected fault; durations include harness and readiness.",
                        "BFF uses sample chat with actual service and database; no third-party actions.",
                        "PostgreSQL was paused and resumed, preserving its process and existing data."],
        "results": results,
    }
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())

