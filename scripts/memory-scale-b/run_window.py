"""Run and score ONE isolated Windows/PG/BGE soak, without changing power settings."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.parse import quote

from score_soak import grade


PHASES = {"smoke": (900, 120), "mixed": (7200, 180), "stable": (28800, 240),
          "day": (86400, 240)}
PRIOR = {"mixed": "smoke", "stable": "mixed", "day": "stable"}
REPO = Path(__file__).resolve().parents[2]
DATA = Path(r"D:\MyMuse-work\memory-scale-b")
MODEL = DATA.parent / "memory-b"


def run_number(value):
    if not re.fullmatch(r"[4-9]\d{2,3}", str(value), re.ASCII):
        raise ValueError("Use a new isolated run number from 400-999 or 4000-9999")
    return int(value)


def plan(phase, seconds):
    if phase == "segment":
        if not seconds or not 120 <= seconds < 86400:
            raise ValueError("A segment requires 120 to 86399 seconds")
        return seconds, min(180, seconds // 4)
    if seconds is not None:
        raise ValueError("Cannot shorten a named acceptance phase")
    return PHASES[phase]


def preceding(folder, phase, previous):
    if phase not in PRIOR:
        if previous is not None:
            raise ValueError("Unexpected preceding stage")
        return
    if previous is None:
        raise ValueError(f"Pass --previous with a completed {PRIOR[phase]} run")
    n = run_number(previous)
    target = PHASES[PRIOR[phase]][0]
    host = folder / f"host{n}.jsonl"
    report = grade(folder / f"pg{n}.log", target, host if host.exists() else None)
    if not report["passed"] or report["configuredSeconds"] != target:
        raise ValueError("The preceding phase did not pass independently")
    if (folder / f"window{n}.json").exists():
        source = json.loads((folder / f"window{n}.json").read_bytes())
        if source["phase"] != PRIOR[phase] or source["revision"] != report["build"]:
            raise ValueError("Not an eligible predecessor")
        final=json.loads((folder / f"soak{n}.json").read_bytes())
        if not final.get("passed") or final.get("clientExit")!=0 or final.get("logSha256")!=report["logSha256"]:
            raise ValueError("Missing final successful exit or conflicting evidence")


def environment(root, model, n, revision, seconds, warmup):
    token = (root / "tmp" / "pg-password.txt").read_text(encoding="utf-8-sig").strip()
    if not token:
        raise ValueError("Missing isolated PostgreSQL password")
    env = {k: v for k,v in os.environ.items()
           if not k.upper().startswith(("PG", "MYMUSE_", "GOOGLE_", "EXPO_", "DEEPSEEK_", "OPENAI_"))
           and k.upper() not in {"DATABASE_URL", "NODE_OPTIONS", "PYTHONPATH"}
           and "API_KEY" not in k.upper()}
    env.update(
        PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1", MYMUSE_BGE_DIR=str(model),
        PYTHONPATH=os.pathsep.join([str(model / "cpu"), str(REPO / "services" / "agent_core")]),
        TEMP=str(root/"tmp"), TMP=str(root/"tmp"), MYMUSE_BGE_THREADS="2",
        OPENBLAS_NUM_THREADS="1", MYMUSE_BENCH_REVISION=revision,
        MYMUSE_TEST_PG=("postgresql://mymuse_scale_b:" + quote(token, safe="") +
                        f"@127.0.0.1:25489/mymuse_vector{run_number(n)}"),
        MYMUSE_RETRIEVAL_BACKEND="pgvector", MYMUSE_PG_BOUNDED="on",
        MYMUSE_BENCH_INTERVAL_MS="300", MYMUSE_SOAK_WARMUP_SECONDS=str(warmup),
        MYMUSE_SOAK_SECONDS=str(seconds),
    )
    return env


def capture(*args):
    return subprocess.check_output(args, cwd=REPO, text=True, timeout=25).strip()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("phase", choices=[*PHASES, "segment"])
    p.add_argument("number", type=run_number)
    p.add_argument("--previous", type=run_number)
    p.add_argument("--seconds", type=int, help="Only for an exploratory segment")
    p.add_argument("--container", default="mymuse-accept-b-434")
    p.add_argument("--check", action="store_true", help="Preflight only; no writes")
    args=p.parse_args()
    if os.name != "nt" or not re.fullmatch(r"mymuse-accept-b-[0-9]{3,5}", args.container):
        p.error("Requires the isolated Windows benchmark environment")
    n = args.number
    folder = DATA / "reports"
    seconds, warmup = plan(args.phase, args.seconds)
    preceding(folder,args.phase,args.previous)
    log = folder / f"pg{n}.log"
    host = folder / f"host{n}.jsonl"
    output = folder / f"soak{n}.json"
    trace = folder / f"window{n}.json"
    if any(f.exists() for f in (log,host,output,trace)):
        p.error("Run id already exists, keeping prior evidence")
    if shutil.disk_usage(folder).free < 16 * 2**30:
        p.error("Insufficient free disk; keep a minimum reserve of 15 GiB")
    if not (MODEL/"model_quantized.onnx").is_file() or not (MODEL/"tokenizer.json").is_file():
        p.error("Local model not found")
    revision=capture("git", "rev-parse", "HEAD")
    if not re.fullmatch("[0-9a-f]{40}",revision):
        p.error("Untraceable revision")
    if capture("git","status","--porcelain","--","apps/server/src","services/agent_core/app",
               "benchmarks/pg-memory-live.ts","benchmarks/memory-scale-b/host_metrics.py",
               "benchmarks/memory-scale-b/live_service.py","tests/setup.ts","packages/domain/src"):
        p.error("Use a committed application build for the measurement")
    if capture("docker","port",args.container,"5432/tcp") != "127.0.0.1:25489":
        p.error("Wrong loopback-only database")
    env=environment(DATA,MODEL,n,revision,seconds,warmup)
    db=f"mymuse_vector{n}"
    docker=["docker","exec",args.container]
    sql=["psql","-X","-U","mymuse_scale_b","-v","ON_ERROR_STOP=1","-At"]
    if capture(*docker,*sql,"-d","mymuse_scale_b","-c",
               f"SELECT datname FROM pg_database WHERE datname='{db}'"):
        p.error("Test DB already exists; use a fresh number")
    info=dict(phase=args.phase,number=n,previous=args.previous,revision=revision,
              seconds=seconds,warmup=warmup,isolated=True,external="simulated",wake=False)
    print(json.dumps(info),flush=True)
    if args.check:
        return 0
    with trace.open("x",encoding="utf8") as f:
        json.dump(info,f)
    subprocess.run([*docker,"createdb","-U","mymuse_scale_b",db],check=True,timeout=60)
    subprocess.run([*docker,*sql,"-d",db,"-c","CREATE EXTENSION vector"],check=True,timeout=60)
    base=[sys.executable,"-B","-u"]
    sample=10 if seconds<1200 else 30
    monitor=[*base,"benchmarks/memory-scale-b/host_metrics.py",str(host),
             "--interval",str(sample),"--seconds",str(seconds+warmup+300),"--until",str(log)]
    service=[*base,"benchmarks/memory-scale-b/live_service.py",str(log),
             "benchmarks/pg-memory-live.ts","--isolated-throughput"]
    if args.phase=="mixed":
        service.append("--bursts")
    public={k:v for k,v in env.items() if k!="MYMUSE_TEST_PG"}
    with subprocess.Popen(monitor,env=public,cwd=REPO) as watch:
        try:
            status=subprocess.call(service,env=env,cwd=REPO)
        finally:
            if watch.poll() is None:
                watch.terminate()
            watch.wait(timeout=30)
    if not log.is_file() or not host.is_file():
        raise RuntimeError("Startup failed before evidence was captured")
    result=grade(log,seconds,host)
    result.update(phase=args.phase,clientExit=status)
    if status or args.phase=="segment":
        result["windowPassed"]=result["passed"]
        result["passed"]=False
        result["reason"]="client failed" if status else "exploratory segment, no stage credit"
    with output.open("x",encoding="utf8") as f:
        json.dump(result,f,ensure_ascii=False,indent=2,allow_nan=False)
        f.write("\n")
    print(json.dumps({k:result[k] for k in ("run","phase","passed","effectiveSeconds","gates",
                                            "windowPassed","reason") if k in result}))
    return 0 if result["passed"] or (args.phase=="segment" and not status and result.get("windowPassed")) else 1


if __name__=="__main__":
    raise SystemExit(main())
