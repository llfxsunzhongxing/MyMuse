"""Local synthetic drill only. Log durations and memory, never request arguments."""
import functools
import json
import os
import sys
import time

import uvicorn

from app import rank, vector_pages


def rss():
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD),
                    ("peak", ctypes.c_size_t), ("resident", ctypes.c_size_t),
                    ("other", ctypes.c_size_t * 6)]

    info = Counters()
    info.cb = ctypes.sizeof(info)
    if ctypes.windll.kernel32.K32GetProcessMemoryInfo(
            wintypes.HANDLE(-1), ctypes.byref(info), info.cb):
        return [info.resident >> 20, info.peak >> 20, info.faults]


def observe(module, name):
    original = getattr(module, name)

    @functools.wraps(original)
    def wrap(*args, **kwargs):
        tick = time.perf_counter()
        cpu = time.thread_time()
        try:
            return original(*args, **kwargs)
        finally:
            print(json.dumps({"stage": name, "ms": round(1000*(time.perf_counter()-tick), 1),
                              "cpu": round(1000*(time.thread_time()-cpu), 1),
                              "rss": rss(), "at": time.time(), "pid": os.getpid()}), flush=True)
    setattr(module, name, wrap)


if __name__ == "__main__":
    for component in ("exchange", "_vectors", "encode"):
        observe(rank, component)
    for component in ("publish", "lookup", "exchange_pages"):
        observe(vector_pages, component)
    uvicorn.run("app.main:app", host="127.0.0.1", port=int(sys.argv[1]), access_log=False)
