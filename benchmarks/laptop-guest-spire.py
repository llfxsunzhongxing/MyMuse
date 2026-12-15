"""Test SPIRE Workload API issuance and rotation inside two actual Cloud Hypervisor VMs."""

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import struct
import subprocess
import threading
import tempfile
import time
import urllib.request
from contextlib import ExitStack
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOSTS = {"spire-a": ("192.0.2.1", "192.0.2.2"), "spire-b": ("192.0.2.5", "192.0.2.6")}
ASSETS = Path("/assets")
ROOT = Path("/vm/guest-spire")
WORK = Path("/run/guest-spire")
SPIRE_PORT = 18081
INFRA_PORT = 48901
CH = ASSETS / "cloud-hypervisor-static"
DISK = ASSETS / "guest.raw"
GUEST_UID = "2500"


def command(*argv, **kwargs):
    return subprocess.check_output([str(arg) for arg in argv], stderr=subprocess.STDOUT, **kwargs)


def wait(callback, deadline=30):
    end = time.monotonic() + deadline
    failure = None
    while time.monotonic() < end:
        try:
            value = callback()
            if value:
                return value
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            failure = error
        time.sleep(0.5)
    raise RuntimeError(f"Lab readiness deadline elapsed ({type(failure).__name__})")


def api(agent=None, operation=None, body=None):
    path = "/health" if agent is None else f"/v1/machines/{agent}/{operation}"
    payload = None if agent is None else json.dumps(body or {}).encode()
    headers = {"Content-Type": "application/json"}
    with urllib.request.urlopen(
        urllib.request.Request(f"http://127.0.0.1:{INFRA_PORT}" + path, payload, headers), timeout=25
    ) as response:
        return json.load(response)


def prepare_disk(bootstrap):
    image = ROOT / "guest-spire.raw"
    if image.exists():
        return image
    stage = ROOT / "guest-building.raw"
    partition = ROOT / "guest-partition.ext4"
    unit = WORK / "guest.service"
    unit.write_text("""[Unit]
Description=SPIRE for the MyMuse KVM test guest
After=local-fs.target
[Service]
Type=simple
UMask=0077
ExecStartPre=/usr/bin/python3 /usr/local/bin/mymuse-guest-bootstrap.py
ExecStart=/usr/local/bin/spire-agent run -config /run/mymuse-spire-lab/agent.conf
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
""")
    shutil.copyfile(DISK, stage)
    command("dd", f"if={DISK}", f"of={partition}", "bs=1M", "skip=1", "count=3071", "conv=sparse")
    work_agent = WORK / "spire-agent"
    instructions = [
        f"write {work_agent} /usr/local/bin/spire-agent",
        "set_inode_field /usr/local/bin/spire-agent mode 0100755",
        f"write {bootstrap} /usr/local/bin/mymuse-guest-bootstrap.py",
        f"write {unit} /etc/systemd/system/mymuse-spire-lab.service",
        "symlink /etc/systemd/system/multi-user.target.wants/mymuse-spire-lab.service ../mymuse-spire-lab.service",
    ]
    debug_commands = WORK / "debugfs.txt"
    debug_commands.write_text("\n".join(instructions) + "\n")
    output = command("debugfs", "-w", "-f", debug_commands, partition).decode()
    if re.search(r"File not found|Could not|No free|already exists", output, re.I):
        raise RuntimeError("Guest filesystem preparation failed")
    for item in ("/usr/local/bin/spire-agent",
                 "/etc/systemd/system/multi-user.target.wants/mymuse-spire-lab.service"):
        assert b"Inode:" in command("debugfs", "-R", f"stat {item}", partition)
    command("dd", f"if={partition}", f"of={stage}", "bs=1M", "seek=1", "conv=notrunc")
    stage.replace(image)
    partition.unlink()
    return image


def extract(role):
    archive = ASSETS / "spire" / f"{role}.tar.gz"
    found = next(
        item for item in command("tar", "-tzf", archive).decode().splitlines()
        if item.endswith("/spire-" + role)
    )
    path = WORK / ("spire-" + role)
    path.write_bytes(command("tar", "-xOzf", archive, found))
    path.chmod(0o755)
    return path


def serve_bootstrap(host, guest, bundle, token, cleanup):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.client_address[0] != guest or self.path != "/bootstrap":
                self.send_error(404)
                return
            value = json.dumps({"bundle": bundle, "token": token}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(value)

    http = ThreadingHTTPServer((host, 18082), Handler)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    cleanup.callback(http.server_close)
    cleanup.callback(http.shutdown)


def certificate(agent):
    script = (
        "set -e; umask 077; certs=$(mktemp -d); trap 'rm -r \"$certs\"' EXIT; "
        "/usr/local/bin/spire-agent api fetch x509 -silent -timeout 2s "
        '-socketPath /run/mymuse-spire-lab.sock -write "$certs"; '
        'openssl x509 -in "$certs/svid.0.pem" -noout -serial -ext subjectAltName'
    )
    result = api(agent, "exec", {"command": script, "timeoutMs": 5000})
    if result["exitCode"]:
        return None
    serial = re.search(r"serial=([0-9A-Fa-f]+)", result["output"])
    san = re.search(r"URI:(spiffe://[^\s,]+)", result["output"])
    if not serial or not san:
        return None
    return {"serial": serial[1], "spiffeId": san[1]}


def ping_guest(guest):
    # Linux datagram ICMP computes the checksum and assigns an echo identifier.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP) as probe:
        probe.settimeout(2)
        try:
            probe.sendto(struct.pack("!BBHHH", 8, 0, 0, 0, 1), (guest, 0))
            packet, sender = probe.recvfrom(128)
            return packet[:1] == b"\x00" and sender[0] == guest
        except OSError:
            return False


def main():
    global WORK
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("bootstrap", type=Path)
    args = parser.parse_args()
    started = datetime.now(timezone.utc).isoformat()
    results = []
    network_fault = None
    stage = "prepare temporary directories"
    error = None
    try:
        assert os.geteuid() == 0 and os.path.exists("/dev/kvm"), "dedicated Linux KVM container required"
        ROOT.mkdir(exist_ok=True)
        WORK = Path(tempfile.mkdtemp(prefix="guest-spire-", dir="/run"))
        infra_dir = ROOT / WORK.name
        with ExitStack() as cleanup:
            stage = "extract SPIRE binaries and prepare private lab guest image"
            server = extract("server")
            extract("agent")
            image = prepare_disk(args.bootstrap)
            stage = "bring up isolated TAP interfaces"
            taps = {agent: "mm" + hashlib.sha256(agent.encode()).hexdigest()[:12] for agent in HOSTS}
            for agent, (host, _) in HOSTS.items():
                tap = taps[agent]
                command("ip", "tuntap", "add", "dev", tap, "mode", "tap")
                cleanup.callback(lambda name=tap: subprocess.run(
                    ["ip", "tuntap", "del", "dev", name, "mode", "tap"], check=False
                ))
                command("ip", "addr", "add", host + "/30", "dev", tap)
                command("ip", "link", "set", "dev", tap, "up")

            def spawn(name, argv, env=None):
                stream = cleanup.enter_context((WORK / (name + ".log")).open("wb"))
                process = subprocess.Popen(argv, env=env, stdout=stream, stderr=stream)
                def stop():
                    if process.poll() is None:
                        process.terminate()
                        process.wait(timeout=8)
                cleanup.callback(stop)

            stage = "start SPIRE Server and register the two isolated join identities"
            server_socket = WORK / "server.sock"
            config = WORK / "server.conf"
            config.write_text(f"""
server {{
  bind_address = "0.0.0.0"
  bind_port = "{SPIRE_PORT}"
  socket_path = "{server_socket}"
  trust_domain = "mymuse.local"
  data_dir = "{WORK}"
}}
plugins {{
  DataStore "sql" {{ plugin_data {{
    database_type = "sqlite3"
    connection_string = "{WORK}/datastore.sqlite3"
  }} }}
  NodeAttestor "join_token" {{ plugin_data {{}} }}
  KeyManager "disk" {{ plugin_data {{ keys_path = "{WORK}/keys.json" }} }}
}}
""")
            spawn("server", [server, "run", "-config", config])
            wait(server_socket.exists)
            bundle = command(server, "bundle", "show", "-socketPath", server_socket, "-format", "pem").decode()
            for agent, (host, guest) in HOSTS.items():
                node = "spiffe://mymuse.local/node/agent/" + agent
                token_result = command(
                    server, "token", "generate", "-socketPath", server_socket,
                    "-spiffeID", node, "-ttl", "300",
                ).decode()
                match = re.search(r"^Token:\s*(\S+)", token_result, re.M)
                if not match:
                    raise RuntimeError("SPIRE did not return a join token")
                command(
                    server, "entry", "create", "-socketPath", server_socket, "-parentID", node,
                    "-spiffeID", "spiffe://mymuse.local/agent/" + agent,
                    "-selector", "unix:uid:" + GUEST_UID, "-x509SVIDTTL", "40",
                )
                serve_bootstrap(host, guest, bundle, match[1], cleanup)

            stage = "boot both actual Cloud Hypervisor guests"
            spawn("infra", [ASSETS / "mymuse-infra"], {
                **os.environ,
                "MYMUSE_ENCRYPTION_KEY": (Path("/run") / "mymuse-fault.key").read_text().strip(),
                "MYMUSE_INFRA_ADDRESS": f"127.0.0.1:{INFRA_PORT}",
                "DATA_DIR": str(infra_dir), "MYMUSE_GUEST_DISK": str(image),
                "MYMUSE_CH_TAP": "mm{id}",
            })
            wait(api)

            def stop_guest(agent):
                try:
                    api(agent, "stop")
                except OSError:
                    pass

            for agent in HOSTS:
                assert api(agent, "start")["provider"] == "cloud-hypervisor"
                cleanup.callback(stop_guest, agent)

            stage = "fetch and observe automatic certificate rotation from each guest Workload API"
            first = {agent: wait(lambda name=agent: certificate(name), 35) for agent in HOSTS}
            assert len({entry["serial"] for entry in first.values()}) == len(HOSTS)
            for agent in HOSTS:
                expected = "spiffe://mymuse.local/agent/" + agent
                assert first[agent]["spiffeId"] == expected
                def rotated():
                    current = certificate(agent)
                    return current if current and current["serial"] != first[agent]["serial"] else None
                renewed = wait(rotated, 85)
                assert renewed["spiffeId"] == expected
                results.append({"agent": agent, "before": first[agent], "renewed": renewed})

            stage = "interrupt A's management TAP and confirm B remains reachable"
            for _, address in HOSTS.values():
                assert wait(lambda addr=address: ping_guest(addr), 8)
            a_addr, b_addr = HOSTS["spire-a"][1], HOSTS["spire-b"][1]
            a_tap = taps["spire-a"]
            command("ip", "link", "set", "dev", a_tap, "down")
            try:
                assert not ping_guest(a_addr)
                assert ping_guest(b_addr)
            finally:
                command("ip", "link", "set", "dev", a_tap, "up")
            assert wait(lambda: ping_guest(a_addr), 10)
            assert wait(lambda: certificate("spire-a"), 10)["spiffeId"] == first["spire-a"]["spiffeId"]
            network_fault = {"matrixId": 9, "aUnreachableWhileDown": True,
                             "bStayedReachable": True, "aReachableAfterUp": True,
                             "sameSpiffeIdAfterRecovery": True}
    except Exception as cause:
        error = {"stage": stage, "type": type(cause).__name__}
        if isinstance(cause, subprocess.CalledProcessError):
            error["exitCode"] = cause.returncode
        elif isinstance(cause, (AssertionError, RuntimeError)):
            error["reason"] = str(cause)
    report = {
        "kind": "real-kvm-guest-spiffe-rotation", "startedAt": started,
        "environment": {"kernel": platform.release(), "guestMemory": "1 GiB",
                        "guestVCPUs": 2, "spire": "1.14.0", "hypervisor": "v55.0"},
        "provider": "Cloud Hypervisor + SPIRE", "realCloudHypervisor": True,
        "samples": len(HOSTS), "numerator": len(results), "denominator": len(HOSTS),
        "command": "python3 /tmp/laptop-guest-spire.py <report> /tmp/laptop-guest-bootstrap.py",
        "limitations": ["Private TAP only, no default route. Tested via short-lived 40 second SVIDs.",
                        "TAP fault verifies targeted management reachability and SVID availability.",
                        "Calendar OAuth and production bootstrap are separate."],
        "results": results, "networkFault": network_fault, "error": error,
    }
    args.report.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({"passed": len(results), "attempted": len(HOSTS), "error": error}))
    return int(error is not None or len(results) != len(HOSTS))


if __name__ == "__main__":
    raise SystemExit(main())

