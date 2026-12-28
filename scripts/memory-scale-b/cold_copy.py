"""Disposable cold-data probe. Only targets the named, local synthetic test volume.

Creates a new, random FILE_COPY database, verifies the absence of shared
relation buffers and evicts only clean pages in the copy, never the host.
Drop only the OID created here, without terminating connections.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time

from million_fixture import profile, require, VOLUME, DATABASE
from run_capacity import BENCH, DATA, MODEL, capture, make_env, run_number

# Single database subdirectory, mounted read-only. mincore measures the
# guest kernel's cache, not Windows' VHD cache or the storage controller.
EVICT = """
import ctypes as c, os, mmap, pathlib, json
lib=c.CDLL(None,use_errno=True)
total=resident=0
for f in pathlib.Path('/copy').iterdir():
    if not f.is_file() or f.is_symlink(): raise RuntimeError("Unexpected directory layout")
    with f.open("rb") as fp:
        size=os.fstat(fp.fileno()).st_size
        if not size: continue
        total+=size
        os.posix_fadvise(fp.fileno(),0,0,os.POSIX_FADV_DONTNEED)
        with mmap.mmap(fp.fileno(),0,access=mmap.ACCESS_COPY) as mm:
            n=(size+mmap.PAGESIZE-1)//mmap.PAGESIZE
            vec=(c.c_ubyte*n)()
            if lib.mincore(c.c_void_p(c.addressof(c.c_char.from_buffer(mm))),c.c_size_t(size),vec):
                raise OSError(c.get_errno())
            resident+=sum(v&1 for v in vec)
print(json.dumps(dict(bytes=total,resident=resident)))
"""


def measure(number, folder):
    rev = capture("git", "rev-parse", "HEAD")
    require(not capture("git", "status", "--porcelain"), "Changed source")
    cid, setup = profile()
    require(not setup["peers"] and shutil.disk_usage(DATA).free > 24*2**30, "Busy or low disk")
    require(capture("docker", "--context", "desktop-linux", "exec", cid, "id", "-u", "postgres")
            == "999", "Unexpected volume owner")
    copy = "mymuse_cold_" + secrets.token_hex(8)
    docker = ["docker", "--context", "desktop-linux"]

    def sql(query, db="postgres"):
        return subprocess.check_output([*docker, "exec", cid, "psql", "-XAt",
                                        "-v", "ON_ERROR_STOP=1", "-U", "mymuse_scale_b",
                                        "-d", db, "-c", query], timeout=420, text=True).strip()

    target = folder / f"cold{number}.json"
    raw = target.with_suffix(".log")
    mem = target.with_suffix(".memory.json")
    require(not any(f.exists() for f in (raw, mem, target)), "Existing output")
    lookup = f"SELECT oid FROM pg_database WHERE datname='{copy}'"
    require(not sql(lookup), "Existing name")
    print("Creating isolated copy", copy, flush=True)
    sql(f"CREATE DATABASE {copy} TEMPLATE {DATABASE} STRATEGY FILE_COPY")
    oid = sql(lookup)
    require(oid.isdecimal() and oid != sql(f"SELECT oid FROM pg_database WHERE datname='{DATABASE}'"),
            "Could not establish ownership")
    try:
        # This extension exists only in the clone. Exclude catalog pages.
        sql("CREATE EXTENSION IF NOT EXISTS pg_buffercache", copy)
        blocks = int(sql("SELECT count(*) FROM pg_buffercache b JOIN pg_class r "
                         "ON b.relfilenode=pg_relation_filenode(r.oid) "
                         f"WHERE b.reldatabase={oid} AND r.relnamespace='public'::regnamespace", copy))
        require(blocks == 0, "Application relations are not cold")
        pages = json.loads(subprocess.check_output([
            *docker, "run", "--rm", "--pull=never", "--network=none", "--read-only", "--user=999:999",
            "--mount", f"type=volume,source={VOLUME},target=/copy,readonly,volume-subpath=base/{oid}",
            "python:3.12-slim", "python", "-B", "-c", EVICT], timeout=100))
        print("Clone page check", pages, flush=True)
        require(pages["bytes"] > 8*2**30 and pages["resident"] < 1024, "File cache not cold")
        env = make_env(DATA, MODEL, number, rev, "1m", 48, True)
        env.update(MYMUSE_COLD_COPY=copy, MYMUSE_COLD_OID=oid, NODE_NO_WARNINGS="1",
                   TMP=str(folder), TEMP=str(folder))
        start = time.monotonic()
        trial = subprocess.run([sys.executable, "-B", BENCH/"live_service.py", "--shared-host",
                                "--memory-log", mem, raw, BENCH/"pg-cold-copy.ts"], env=env, timeout=220)
        report = dict(revision=rev, sharedBlocks=blocks, pages=pages, exit=trial.returncode,
                      wallSeconds=time.monotonic()-start)
        with target.open("x", encoding="utf8") as f:
            json.dump(report, f)
        trial.check_returncode()
    finally:
        require(sql(lookup) == oid, "Database identity changed")
        sql(f"DROP DATABASE {copy}")
        print("Removed disposable database", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("number", type=run_number)
    parser.add_argument("folder", type=Path)
    opts = parser.parse_args()
    measure(opts.number, opts.folder.resolve())
