"""Opt-in Windows telemetry for the two synthetic benchmark children only.

The V8 old-space limit is not a cap on process, model or PostgreSQL memory.
Report the separate working set peaks and the lowest sampled host headroom.
"""
import ctypes
from ctypes import wintypes as w
import json
import os
import subprocess
import sys


class MemoryStatus(ctypes.Structure):
    _fields_ = [("length", w.DWORD), ("load", w.DWORD)] + [
        (k, ctypes.c_uint64) for k in ("total", "free", "page", "free_page",
                                      "virtual", "free_virtual", "extended")
    ]


class Counters(ctypes.Structure):
    _fields_ = [("length", w.DWORD), ("faults", w.DWORD)] + [
        (k, ctypes.c_size_t) for k in ("peak", "current", "max_paged", "paged",
                                      "max_nonpaged", "nonpaged", "page", "peak_page")
    ]


def windows_memory():
    if os.name != "nt":
        raise OSError("Local probe requires Windows memory counters")
    point = MemoryStatus()
    point.length = ctypes.sizeof(point)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(point)):
        raise ctypes.WinError()
    return point.free // (2**20), point.free_page // (2**20)


def available():
    return windows_memory()[0]


def admit(minimum):
    if type(minimum) is not int or minimum < 1024:
        raise ValueError("Reserve at least 1024 MiB before loading a local model")
    mib = available()
    if mib < minimum:
        raise RuntimeError(f"Host headroom {mib} MiB below {minimum} MiB, no new batch")
    return mib


def starting_memory(minimum):
    """None is the explicit shared-host policy, never a fallback on failure."""
    if minimum is not None:
        return admit(minimum), None
    free, commit = windows_memory()
    # ullAvailPageFile is the commit headroom available to this process.
    # It is neither free physical memory nor the size of a swap file.
    if free < 512 or commit < 3072:
        raise RuntimeError(f"Shared host has {free} MiB available and {commit} MiB commit headroom")
    return free, commit


def interpreter(env):
    # On Windows, venv\\Scripts\\python.exe is often a small redirector.
    # Reading its process handle would miss the model entirely. Use the same
    # CPython venv entry mechanism but start the interpreter directly so the
    # Popen handle, peak and termination all belong to the uvicorn process.
    if os.name == "nt" and sys.prefix != sys.base_prefix:
        env["__PYVENV_LAUNCHER__"] = sys.executable
        return sys._base_executable
    return sys.executable


def peak(child):
    # CPython keeps its Windows process handle until the Popen object is freed.
    # Only use the two handles created here, never enumerate other processes.
    info = Counters()
    info.length = ctypes.sizeof(info)
    if not ctypes.windll.psapi.GetProcessMemoryInfo(
            w.HANDLE(int(child._handle)), ctypes.byref(info), info.length):
        if child.poll() is None:
            raise ctypes.WinError()
        return 0
    return (info.peak + (2**20 - 1)) // (2**20)


def track(client, server, path, start, start_commit=None):
    shared = start_commit is not None
    low_commit, longest = start_commit, 0
    samples, low, model, node, pressured = 0, start, 0, 0, 0
    with path.open("x", encoding="utf8") as report:
        try:
            while True:
                if shared:
                    free, commit = windows_memory()
                    low_commit = min(low_commit, commit)
                else:
                    free = available()
                low = min(low, free)
                pressured = pressured + 1 if free < (256 if shared else 768) else 0
                longest = max(longest, pressured)
                model = max(model, peak(server))
                node = max(node, peak(client))
                samples += 1
                # Never suspend a timed request or turn a partial run into a pass.
                # Only our two synthetic workers are terminated by the finally
                # blocks. PostgreSQL and unrelated applications are untouched.
                emergency = (free < 192 or low_commit < 1536) if shared else free < 512
                if emergency or pressured >= 4 or model + node > 768:
                    raise MemoryError("Stopped synthetic batch under memory pressure")
                try:
                    return client.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if client.poll() is None:
                client.terminate()
                client.wait(timeout=20)
            sample = dict(samples=samples, startFreeMiB=start, minFreeMiB=low,
                          bgePeakWorkingSetMiB=model, nodePeakWorkingSetMiB=node)
            if shared:
                sample.update(profile="shared-host-v1", startCommitMiB=start_commit,
                              minCommitMiB=low_commit, consecutiveBelow256=longest)
            json.dump(sample, report, allow_nan=False)
            report.write("\n")
