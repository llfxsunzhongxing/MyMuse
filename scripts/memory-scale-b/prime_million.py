"""Optional, separately measured page-cache preparation for the synthetic 1m fixture.

Reads the IVFFlat relation in 16 MiB windows without reading a question or
returning a vector. The packaged pg_prewarm extension is only visible inside
one transaction, unconditionally rolled back. Never use on a serving DB.
"""
import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys

from run_local_probe import (BENCH, DATA, MODEL, PRESETS, REPO, capture,
                             make_env, origin, run_number, sample)
from score_capacity import check, digest, numbers


SCRIPT = r"""
const {Client}=require('pg');
const os=require('node:os');
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const url = new URL(process.env.MYMUSE_CAPACITY_PG);
assert(url.protocol==="postgresql:" && url.hostname==="127.0.0.1" &&
  url.username==="mymuse_scale_b" && url.port==="25489" &&
  url.pathname==="/mymuse_capacity1m" && !url.search && !url.hash);
const c = new Client({connectionString:url.href,connectionTimeoutMillis:5000,query_timeout:8000});
const check = async () => {
  const {rows:[r]}=await c.query(
   "SELECT current_database() db,current_user usr,pg_postmaster_start_time()=$1::timestamptz AS same_boot,"+
   "current_setting('block_size')::int unit, pg_relation_size('public.memory_bounded_ivf') bytes,"+
   "(SELECT default_version FROM pg_available_extensions WHERE name='pg_prewarm') ext,"+
   "(SELECT count(*)::int FROM pg_extension WHERE extname='pg_prewarm') installed,"+
   "(SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) peers",[process.env.TEST_BOOT]);
  assert(r.db==="mymuse_capacity1m" && r.usr==="mymuse_scale_b" &&
    r.same_boot && r.unit===8192 && r.bytes===process.env.TEST_INDEX_BYTES &&
    r.peers===0 && r.ext==="1.2" && r.installed===0);
  return Number(r.bytes)/r.unit;
};
const free=()=>Math.floor(os.freemem()/2**20);
(async()=>{
  await c.connect();
  try{
    const began=performance.now(), total=await check(), chunk=2048;
    let blocks=0, low=free(), maxMs=0, windows=0, paused=0;
    assert(Number.isSafeInteger(total)&&total>0&&total<=262144);
    await c.query("BEGIN");
    try{
      await c.query("SET LOCAL statement_timeout='3500ms'");
      await c.query("SET LOCAL lock_timeout='1000ms'");
      await c.query("SET LOCAL idle_in_transaction_session_timeout='30s'");
      await c.query("CREATE EXTENSION pg_prewarm WITH SCHEMA public VERSION '1.2'");
      while(blocks<total){
        const remaining=free();
        low=Math.min(low,remaining);
        if (remaining<384 || performance.now()-began>120000) break;
        if (remaining<640) {
          if (paused>=80) break;
          paused++;
          await wait(250);
          continue;
        }
        const end=Math.min(total,blocks+chunk), start=performance.now();
        const {rows:[r]}=await c.query(
          "SELECT public.pg_prewarm('public.memory_bounded_ivf'::regclass,'read','main',$1,$2) n",
          [blocks,end-1]);
        assert.equal(Number(r.n),end-blocks);
        maxMs=Math.max(maxMs,performance.now()-start);
        blocks=end;
        windows++;
        await wait(250);
      }
    } finally {
      await c.query("ROLLBACK");
    }
    assert.equal(await check(),total);
    console.log(JSON.stringify({blocks,total,windows,paused,lowMiB:Math.min(low,free()),
      rolledBack:true,ms:Math.round(performance.now()-began),maxMs:Math.ceil(maxMs)}));
  } finally {await c.end()}
})().catch(e=>{console.error("Prime failed",e.code??"fixture");process.exit(1)});
"""


def validate(report):
    a, b = report["before"], report["after"]
    r = report["read"]
    digest(report["revision"],40)
    digest(report["session"])
    numbers(r, ("total","blocks","windows","ms","maxMs","lowMiB","paused"))
    check(report["kind"] == "pg-ivfflat-preparation-v1" and r["rolledBack"] is True
          and report["completed"] is (0 < r["blocks"] == r["total"])
          and 0 <= r["blocks"] <= r["total"] <= 262144
          and 0 < r["ms"] and 0 <= r["maxMs"] <= r["ms"]+1 and 0 <= r["paused"] <= 80
          and r["windows"] == (r["blocks"]+2047)//2048
          and (r["blocks"] % 2048 == 0 or report["completed"])
          and a["bytes"] == b["bytes"] == r["total"]*8192
          and a["boot"] == b["boot"] and a["lists"] == b["lists"] == 1536
          and a["deadlocks"] == b["deadlocks"]
          and datetime.fromisoformat(a["at"]) < datetime.fromisoformat(b["at"]),
          "Invalid page preparation")


def pair(report, frame):
    validate(report)
    last, start = report["after"], frame["before"]
    check(report["completed"] is True and report["session"] == frame["session"]
          and last["boot"] == start["boot"] and last["bytes"] == start["bytes"]
          and last["lists"] == start["lists"] and last["deadlocks"] == start["deadlocks"]
          and all(last[k] <= start[k] for k in ("idx_blks_read","idx_blks_hit","temp_bytes"))
          and datetime.fromisoformat(last["at"]) < datetime.fromisoformat(start["at"]),
          "Preparation must finish before the first timed batch on the same database")


def run(session, number):
    sys.path.insert(0,str(REPO/BENCH))
    from local_budget import starting_memory
    free, _ = starting_memory(None)
    check(free >= 1024, "Insufficient space for the next batch")
    prior, receipt = origin(session)
    rev = capture("git","rev-parse","HEAD")
    env = make_env(DATA,MODEL,number,rev,"1m",PRESETS["1m"][1],True)
    point = sample(env,rev,prior,"1m")
    env.update(TEST_BOOT=point["boot"],
               TEST_INDEX_BYTES=str(point["bytes"]))
    p = subprocess.run(["node","-e",SCRIPT], env=env, cwd=REPO, capture_output=True, timeout=155)
    if p.returncode:
        raise RuntimeError("Index preparation failed. Check the PG fixture and its installed packages.")
    reading = json.loads(p.stdout)
    result = dict(kind="pg-ivfflat-preparation-v1", session=receipt, revision=rev, before=point,
                  read=reading, after=sample(env,rev,prior,"1m"),
                  completed=reading["blocks"] == reading["total"])
    validate(result)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("session", type=run_number)
    p.add_argument("number", type=run_number)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    check(not args.out.exists(), "Keep existing preparation logs")
    data = run(args.session, args.number)
    with args.out.open("x", encoding="utf8") as out:
        json.dump(data, out, allow_nan=False, indent=2)
        out.write("\n")
    print(data["read"])
    check(data["completed"], "Interrupted by host pressure. No retrieval measurement.")
