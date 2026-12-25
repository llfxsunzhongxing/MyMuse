"""Aggregate Windows load during a manual benchmark; no user/process data."""
import argparse
import ctypes as ct
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import time

METRICS = {
    "freeMiB": r"\Memory\Available MBytes",
    "committedPct": r"\Memory\% Committed Bytes In Use",
    "pagesInPerSec": r"\Memory\Pages Input/sec",
    "pagesOutPerSec": r"\Memory\Pages Output/sec",
    "diskQueue": r"\PhysicalDisk(_Total)\Avg. Disk Queue Length",
    "cpuPct": r"\Processor(_Total)\% Processor Time",
}


class Reading(ct.Structure):
    _fields_ = [("status", ct.c_uint32), ("value", ct.c_double)]


def check(rc):
    if rc:
        raise RuntimeError("Counter read failed " + hex(rc & 0xffffffff))


def collect(interval, seconds, root, output, until=None):
    if os.name != "nt":
        raise RuntimeError("Uses Windows performance counters")
    pdh = ct.WinDLL("pdh")
    query = ct.c_void_p()
    check(pdh.PdhOpenQueryW(None, 0, ct.byref(query)))
    try:
        counters = {}
        for name, path in METRICS.items():
            h = ct.c_void_p()
            check(pdh.PdhAddEnglishCounterW(query, ct.c_wchar_p(path), 0, ct.byref(h)))
            counters[name] = h
        check(pdh.PdhCollectQueryData(query))
        began = time.monotonic()
        with output.open("x", encoding="utf8") as stream:
            for i in range(1, seconds // interval + 1):
                time.sleep(max(0, began+i*interval-time.monotonic()))
                check(pdh.PdhCollectQueryData(query))
                row = {"at":datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                       "freeGiB":round(shutil.disk_usage(root).free/2**30, 3)}
                for name, handle in counters.items():
                    metric = Reading()
                    rc = pdh.PdhGetFormattedCounterValue(handle, 0x200, None, ct.byref(metric))
                    ok = not rc and metric.status in (0,1)
                    row[name] = round(metric.value, 3) if ok else None
                print(json.dumps(row), file=stream, flush=True)
                if i == 1 or i % 120 == 0:
                    print(json.dumps(row), flush=True)
                if until and until.is_file() and until.stat().st_size:
                    with until.open("rb") as status:
                        status.seek(max(0, until.stat().st_size - 8192))
                        recent = status.read().splitlines()
                    if recent:
                        try:
                            data=json.loads(recent[-1])
                        except (ValueError, UnicodeError):
                            continue
                        if "result" in data or data.get("terminatedCleanly") or data.get("stage") == "end":
                            break
    finally:
        pdh.PdhCloseQuery(query)


if __name__ == "__main__":
    p=argparse.ArgumentParser()
    p.add_argument("output",type=Path)
    p.add_argument("--interval",type=int,default=30)
    p.add_argument("--seconds",type=int,required=True)
    p.add_argument("--until",type=Path)
    args=p.parse_args()
    if not 1<=args.interval<=args.seconds<=90000:
        p.error("Invalid sample interval")
    collect(args.interval,args.seconds,args.output.parent,args.output,args.until)
