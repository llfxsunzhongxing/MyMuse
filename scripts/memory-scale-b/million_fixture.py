"""Inspect or size only the local million-fact acceptance database.

Default is read-only. --fit raises the file cache ceiling of the named,
isolated Docker fixture. It never changes PostgreSQL settings or host limits.
"""

import argparse
from datetime import datetime, timezone
import json
import re
import subprocess

from run_capacity import CONT, DATA
from run_window import run_number

MIB = 1 << 20
STEP = 256 * MIB
# This test container also holds the projection, visibility indexes, the
# current chunk rows and five application connections. Do not size it solely
# from the number of facts, or double-count shared_buffers as Linux cache.
RESERVE = 512 * MIB
CEILING = 3072 * MIB
PORT = {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "25489"}]}
VOLUME = "mymuse_accept_pg434"
DATABASE = "mymuse_capacity1m"
SQL = """
SELECT current_database(), current_setting('server_version_num'),
       (SELECT extversion FROM pg_extension WHERE extname='vector'),
       pg_size_bytes(current_setting('shared_buffers')), pg_relation_size(i.indexrelid),
       i.indisvalid, i.indisready, a.amname,
       (SELECT option_value FROM pg_options_to_table(c.reloptions) WHERE option_name='lists'),
       pg_get_indexdef(i.indexrelid) LIKE '%halfvec_cosine_ops%',
       (SELECT count(*) FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND backend_type='client backend'),
       pg_postmaster_start_time()::text
FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
WHERE i.indexrelid='public.memory_bounded_ivf'::regclass
  AND i.indrelid='public.memory_chunks'::regclass
"""
FORMAT = (
    "{{.Id}}|{{.State.Running}}|{{.State.OOMKilled}}|{{.HostConfig.Memory}}|"
    "{{.HostConfig.MemorySwap}}|{{.HostConfig.NanoCpus}}|"
    "{{json .HostConfig.PortBindings}}|"
    "{{range .Mounts}}{{.Name}}:{{.Destination}};{{end}}|{{.Config.Image}}"
)


def run(*args):
    return subprocess.check_output(
        ["docker", "--context", "desktop-linux", *args], timeout=25, text=True, encoding="utf-8"
    ).strip()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def budget(index_bytes, shared_bytes):
    require(
        all(type(n) is int and n > 0 for n in (index_bytes, shared_bytes)),
        "Missing IVF or shared buffer size",
    )
    return (index_bytes + shared_bytes + RESERVE + STEP - 1) // STEP * STEP


def inspect():
    cid, alive, oom, limit, swap, cpu, ports, mounts, image = run(
        "inspect", "--format", FORMAT, CONT
    ).split("|")
    require(
        re.fullmatch("[a-f0-9]{64}", cid)
        and alive == "true"
        and oom == "false"
        and json.loads(ports) == PORT
        and mounts == VOLUME + ":/var/lib/postgresql/data;"
        and image == "pgvector/pgvector:pg16",
        "Unexpected capacity container",
    )
    return cid, {"limit": int(limit), "memorySwap": int(swap), "nanoCpus": int(cpu)}


def query(cid, sql):
    return run(
        "exec",
        cid,
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "mymuse_scale_b",
        "-d",
        DATABASE,
        "-Atc",
        sql,
    ).split("|")


def profile():
    cid, result = inspect()
    db, pg, vector, shared, size, valid, ready, index, lists, half, peers, uptime = query(cid, SQL)
    require(
        (db, pg, vector, valid, ready, index, lists, half)
        == (DATABASE, "160015", "0.8.7", "t", "t", "ivfflat", "1536", "t"),
        "Unexpected database or index. Do not rebuild the active index here.",
    )
    result.update(
        indexBytes=int(size),
        sharedBuffers=int(shared),
        lists=int(lists),
        recommended=budget(int(size), int(shared)),
        peers=int(peers),
        boot=uptime,
    )
    return cid, result


def fit():
    cid, before = profile()
    old, target = before["limit"], before["recommended"]
    if not old:
        return before, before
    require(
        before["memorySwap"] == old and before["nanoCpus"] == 4000000000,
        "Custom CPU or swap policy; leave it untouched",
    )
    if old >= target:
        return before, before
    require(
        old == 1280 * MIB and target <= CEILING and before["peers"] == 0,
        "Expected idle, original 4-core, no-swap fixture",
    )
    # The VM's available pages already include reclaimable cache. Leave room
    # for other services. Never change Docker Desktop or WSL preferences.
    info = run("exec", cid, "cat", "/proc/meminfo")
    match = re.search(r"^MemAvailable:\s+(\d+)\s+kB", info, re.MULTILINE)
    require(
        match and int(match[1]) * 1024 >= target - old + 1024 * MIB,
        "Not enough available Linux memory to grow the dedicated cache",
    )
    require(
        inspect() == (cid, {key: before[key] for key in ("limit", "memorySwap", "nanoCpus")}),
        "Container changed",
    )
    # Equal values retain the fixture's zero swap allowance.
    run("update", "--memory", str(target), "--memory-swap", str(target), cid)
    current, after = profile()
    require(
        cid == current
        and after["boot"] == before["boot"]
        and after["limit"] == after["memorySwap"] == target
        and after["nanoCpus"] == before["nanoCpus"],
        "Verify fixture limits",
    )
    return before, after


def snapshot():
    cid, result = profile()
    fields = run(
        "exec", cid, "cat", "/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory.stat"
    ).splitlines()
    mem = {row.split()[0]: int(row.split()[1]) for row in fields}
    io = run("exec", cid, "cat", "/sys/fs/cgroup/io.stat")
    reads = [int(v) for v in re.findall(r"\brbytes=(\d+)", io)]
    require(reads and mem["file"] >= mem["shmem"], "No I/O counters")
    hits, fetched, temp, deadlocks = query(
        cid,
        """
      SELECT idx_blks_hit, idx_blks_read, temp_bytes, deadlocks
      FROM pg_statio_user_indexes CROSS JOIN pg_stat_database
      WHERE indexrelname='memory_bounded_ivf' AND datname=current_database()
    """,
    )
    result.update(
        at=datetime.now(timezone.utc).isoformat(),
        cacheBytes=mem["file"] - mem["shmem"],
        refaults=mem["workingset_refault_file"],
        memoryMaxEvents=mem["max"],
        oomKills=mem["oom_kill"],
        deviceReadBytes=sum(reads),
        indexHits=int(hits),
        indexReads=int(fetched),
        tempBytes=int(temp),
        deadlocks=int(deadlocks),
    )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fit", action="store_true", help="Explicitly size the isolated fixture")
    mode.add_argument("--sample", type=run_number, help="Save aggregate counters under a fresh ID")
    args = parser.parse_args()
    if args.fit:
        before, after = fit()
        print(json.dumps({"before": before, "after": after}))
        return
    result = snapshot()
    if args.sample:
        with (DATA / "reports" / f"fixture{args.sample}.json").open("x", encoding="utf8") as f:
            json.dump(result, f, indent=2)
            f.write("\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
