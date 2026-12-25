"""Simultaneous cold application requests to a prebuilt 100k fixture.

Both independent Node servers connect to one PG and one localhost BGE service.
This measures a process restart with a prepared index, not a machine reboot.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys

from run_capacity import BENCH, DATA, MODEL, PRESETS, REPO, capture, make_env, run_number, verify_source


def summarize(rows, revision):
    if not rows or rows[-1].get("stage") != "joined":
        raise ValueError("No complete paired result")
    last = rows[-1]
    if (last["replicas"] != 2 or last["writes"] != 0 or last["totalConcurrency"] != [2,8]
            or not 0 <= last["skewMs"] < 1000 or len(last["wallToFirstMs"]) != 2):
        raise ValueError("Invalid synchronization")
    result = []
    for i in range(2):
        replica = [row for row in rows if row.get("replica")==i]
        if [row["stage"] for row in replica if row["stage"]!="progress"] != [
                "open","ready","boot","cold","http","http","end"]:
            raise ValueError("Incomplete replica")
        start, ready, boot, cold, one, four, end = [r for r in replica if r["stage"]!="progress"]
        if (ready["build"]["revision"]!=revision or ready["inventory"]["facts"]!=100000 or
                start["suite"]!="scoped" or start["samples"]!=144 or
                [one["concurrency"],four["concurrency"]]!=[1,4] or
                not all(row["ms"]["n"]==144 for row in (one,four)) or
                end["issued"]!=297 or any(end[k] for k in
                    ("errors","degraded","paused","outstanding","stale","crossScope"))):
            raise ValueError("Incomplete or unsafe replica")
        result.append(dict(boot=boot["beganMs"],queryHash=start["sha256"],build=ready["build"],
                           coldMs=cold["coldMs"],prepareMs=ready["prepareMs"],appMs=start["appMs"],
                           perProcess1=one["ms"],perProcess4=four["ms"],requests=end["issued"],
                           peakKiB=end["processPeakKiB"]))
    if (result[0]["queryHash"]!=result[1]["queryHash"] or result[0]["build"]!=result[1]["build"] or
            abs(result[0]["boot"]-result[1]["boot"])!=last["skewMs"] or
            last["requests"]!=sum(r["requests"] for r in result)):
        raise ValueError("Unmatched replicas")
    return {**last,"clients":result}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("size",choices=["100k","100kv4"])
    p.add_argument("number",type=run_number)
    p.add_argument("--check",action="store_true")
    a=p.parse_args()
    if os.name!="nt" or shutil.disk_usage(DATA).free < 16 * 2**30:
        p.error("Requires the Windows fixture and at least 16 GiB free")
    revision=capture("git","rev-parse","HEAD")
    verify_source(revision)
    log=DATA/"reports"/f"paired{a.number}.log"
    target=log.with_suffix(".json")
    if log.exists() or target.exists():
        p.error("Use a fresh ID")
    env=make_env(DATA,MODEL,a.number,revision,a.size,PRESETS[a.size][1],True)
    env.update(MYMUSE_BENCH_SAMPLES="144",MYMUSE_BENCH_WRITES="0")
    if a.check:
        return 0
    subprocess.run([sys.executable,"-B","-u",BENCH/"live_service.py",log,BENCH/"pg-replicas.ts"],
                   cwd=REPO,env=env,check=True)
    verify_source(revision)
    raw=log.read_bytes()
    report=summarize([json.loads(line) for line in raw.splitlines() if line.startswith(b"{")],revision)
    report.update(scale=a.size,sha256=hashlib.sha256(raw).hexdigest())
    with target.open("x",encoding="utf8") as f:
        json.dump(report,f,allow_nan=False,indent=2)
        f.write("\n")
    print(json.dumps({k:v for k,v in report.items() if k!="clients"}))


if __name__=="__main__":
    raise SystemExit(main())
