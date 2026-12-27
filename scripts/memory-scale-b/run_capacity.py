"""Reproduce one P4 triplet on the isolated, prebuilt Windows/PG/BGE fixture.

One application build, two independent full question lists and one HTTP run.
A fresh HTTP attempt may cite two completed quality runs but must have a new id.
No service is scheduled, no local data is deleted and no user DB is accepted.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

from run_window import DATA, MODEL, REPO, capture, environment, run_number
from score_capacity import BGE, SIZES, grade, local_triplet, log, suite

# Paired exhaustive reference ranks generated locally from scoped probes.
PRESETS = {"10k": (532, 96), "100k": (534, 96), "100kv4": (582, 96),
           "300k": (546, 48), "1m": (548, 48)}
CONT = "mymuse-accept-b-434"
BENCH = Path("benchmarks/memory-scale-b")
PINNED = ("apps/server/src", "packages/domain/src", "services/agent_core/app",
          "tests/setup.ts", str(BENCH), "scripts/memory-scale-b/score_capacity.py",
          "scripts/memory-scale-b/run_replicas.py",
          "scripts/memory-scale-b/run_window.py", "scripts/memory-scale-b/run_capacity.py")


def make_env(root, model, number, revision, size, probes, wake):
    if size not in PRESETS or type(probes) is not int or probes not in (32, 48, 64, 96, 128):
        raise ValueError("Unregistered size or probe count")
    out = environment(root, model, number, revision, 0, 0)
    db = urlsplit(out.pop("MYMUSE_TEST_PG"))
    out["MYMUSE_CAPACITY_PG"] = db._replace(path="/mymuse_capacity"+size).geturl()
    for k in ("MYMUSE_SOAK_SECONDS", "MYMUSE_SOAK_WARMUP_SECONDS", "MYMUSE_BENCH_INTERVAL_MS"):
        out.pop(k)
    out.update(MYMUSE_PG_INDEX="ivfflat", MYMUSE_PG_PROBES=str(probes),
               MYMUSE_PG_CANDIDATES="128", MYMUSE_PG_WAKE_ON_COMMIT="true" if wake else "false",
               MYMUSE_SCALE_ROOT=str(root))
    return out


def preflight(folder, size, q, http, repeat, revision, probes, wake, oracle, shared=False):
    q = run_number(q)
    ids = [run_number(q + i) for i in range(2)]
    http = run_number(http)
    files = [folder / f"quality{n}.log" for n in ids]
    live = folder / f"http{http}.log"
    output = folder / f"accept{http}.json"
    if live.exists() or output.exists() or (not repeat and any(p.exists() for p in files)):
        raise ValueError("Preserve earlier measurements. Choose unused run IDs")
    if shared:
        if size not in ("10k", "100kv4") or http in ids or probes != 96 or not wake:
            raise ValueError("Shared small runs require the fixed small profile and three separate IDs")
        pending = [live] if repeat else [*files, live]
        if any(path.with_suffix(".memory.json").exists() for path in pending):
            raise ValueError("Preserve previous worker observations. Use unused IDs")
        if repeat:
            from verify_batches import memory
            from verify_million import read_json
            for path in files:
                memory(read_json(path.with_suffix(".memory.json").read_bytes()), True)
    controls = [folder / f"oracle{oracle+i}.json" for i in range(2)]
    for i, path in enumerate(controls):
        header = json.loads(path.read_bytes())
        if not (header.get("scoped") is True and header.get("assisted") is bool(i)
                and header.get("scale")==size and header.get("samples")==1200
                and header.get("model")==BGE):
            raise ValueError("Unexpected exhaustive reference")
        if repeat:
            build, _ = suite(log(files[i])[0], size, bool(i))
            if (build["revision"], build["probes"], build["wakeOnCommit"]) != (revision,probes,wake):
                raise ValueError("Cannot reuse quality from another build or plan")
    return files, controls, live, output


def verify_source(revision):
    if capture("git","rev-parse","HEAD") != revision or capture("git","status","--porcelain","--",*PINNED):
        raise RuntimeError("Application or benchmark changed during the trial")
    if capture("docker","port",CONT,"5432/tcp") != "127.0.0.1:25489":
        raise RuntimeError("Expected the isolated loopback PostgreSQL fixture")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("size", choices=list(PRESETS))
    parser.add_argument("quality", type=run_number, help="First of two consecutive output IDs")
    parser.add_argument("http", type=run_number)
    parser.add_argument("--oracle", type=run_number, help="First of two consecutive reference IDs")
    parser.add_argument("--probes", type=int, choices=(32,48,64,96,128))
    parser.add_argument("--no-wake", action="store_true")
    parser.add_argument("--http-only", action="store_true")
    parser.add_argument("--shared-host", action="store_true",
                        help="Collect SQL and worker evidence for fixed 10k or 100kv4 probes")
    parser.add_argument("--check", action="store_true")
    a = parser.parse_args()
    if os.name != "nt" or shutil.disk_usage(DATA).free < 16 * 2**30:
        parser.error("Use the Windows fixture with at least 16 GiB free")
    revision = capture("git","rev-parse","HEAD")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        parser.error("Missing build")
    folder = DATA / "reports"
    if not all((MODEL / name).is_file() for name in ("model_quantized.onnx","tokenizer.json")):
        parser.error("Missing BGE model")
    default_oracle, default_width = PRESETS[a.size]
    width = a.probes or default_width
    wake = not a.no_wake
    oracle = a.oracle or default_oracle
    env = make_env(DATA,MODEL,a.http,revision,a.size,width,wake)
    verify_source(revision)
    files, refs, live, output = preflight(folder,a.size,a.quality,a.http,a.http_only,
                                          revision,width,wake,oracle,a.shared_host)
    print(json.dumps(dict(size=a.size, facts=SIZES[a.size], revision=revision,
                          probes=width, wake=wake, references=[oracle,oracle+1],
                          logs=[p.name for p in [*files,live]])),flush=True)
    if a.check:
        return 0

    def service(path, script, samples, args):
        verify_source(revision)
        print("Start",path.name,flush=True)
        child=dict(env,MYMUSE_BENCH_SAMPLES=str(samples),MYMUSE_BENCH_WRITES="24")
        flags = (["--shared-host","--memory-log",path.with_suffix(".memory.json")]
                 if a.shared_host else [])
        subprocess.run([sys.executable,"-B","-u",BENCH/"live_service.py",*flags,path,
                        BENCH/script,*args,"--scoped"],cwd=REPO,env=child,check=True)
        verify_source(revision)

    if not a.http_only:
        for i, ref in enumerate(refs):
            service(files[i],"pg-quality.ts",1200,[ref]+(["--assisted"] if i else []))
            suite(log(files[i])[0],a.size,bool(i))
    service(live,"pg-capacity-http.ts",144,[])
    if a.shared_host:
        result = local_triplet([*files, live])
    else:
        sources = [log(p) for p in [*files,live]]
        result = grade(*(rows for rows,_ in sources))
        result["sourceDigests"] = [sha for _,sha in sources]
    if result["build"]["revision"] != revision or result["size"] != a.size:
        raise ValueError("Version or scale mismatch")
    with output.open("x",encoding="utf8") as f:
        json.dump(result,f,indent=2,allow_nan=False)
        f.write("\n")
    print(json.dumps({k:result[k] for k in ("size","passed","gates")}),flush=True)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
