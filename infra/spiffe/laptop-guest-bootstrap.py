"""Bring up only the private TAP link of a MyMuse SPIRE test guest."""

import fcntl
import hashlib
import json
import socket
import struct
import time
import urllib.request
from pathlib import Path

LAB = (
    ("spire-a", "192.0.2.2", "192.0.2.1"),
    ("spire-b", "192.0.2.6", "192.0.2.5"),
)
STATE = Path("/run/mymuse-spire-lab")


def mac(agent):
    digest = hashlib.sha256(agent.encode()).digest()
    return ":".join(f"{byte:02x}" for byte in bytes([2]) + digest[7:12])


def connect():
    for _ in range(50):
        for interface in Path("/sys/class/net").iterdir():
            for agent, addr, host in LAB:
                if (interface / "address").read_text().strip() == mac(agent):
                    name = interface.name.encode()
                    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
                        for operation, ip in (
                            (0x8916, addr), (0x891C, "255.255.255.252"),
                        ):
                            fcntl.ioctl(control, operation, struct.pack(
                                "16sH2x4s8x", name, socket.AF_INET, socket.inet_aton(ip)
                            ))
                        flags = fcntl.ioctl(control, 0x8913, struct.pack("16s16x", name))
                        current = struct.unpack_from("H", flags, 16)[0]
                        fcntl.ioctl(control, 0x8914, struct.pack("16sH14x", name, current | 1))
                    return host
        time.sleep(0.2)
    raise RuntimeError("MyMuse lab TAP interface did not appear")


def main():
    host = connect()
    STATE.mkdir(mode=0o700, exist_ok=True)
    # The bundle and one-use token are served only on this dedicated private link.
    if not (STATE / "agent.conf").exists():
        url = f"http://{host}:18082/bootstrap"
        for _ in range(25):
            try:
                with urllib.request.urlopen(url, timeout=2) as response:
                    bootstrap = json.load(response)
                break
            except OSError:
                time.sleep(0.5)
        else:
            raise RuntimeError("Private lab bootstrap unavailable")
        for name, value in (("bundle.pem", bootstrap["bundle"]), ("join-token", bootstrap["token"])):
            (STATE / name).write_text(value.rstrip() + "\n")
        (STATE / "agent.conf").write_text(f"""
agent {{
  data_dir = "{STATE}"
  server_address = "{host}"
  server_port = "18081"
  socket_path = "/run/mymuse-spire-lab.sock"
  trust_bundle_path = "{STATE}/bundle.pem"
  trust_domain = "mymuse.local"
  join_token_file = "{STATE}/join-token"
}}
plugins {{
  NodeAttestor "join_token" {{ plugin_data {{}} }}
  KeyManager "disk" {{ plugin_data {{ directory = "{STATE}" }} }}
  WorkloadAttestor "unix" {{ plugin_data {{}} }}
}}
""")

if __name__ == "__main__":
    main()

