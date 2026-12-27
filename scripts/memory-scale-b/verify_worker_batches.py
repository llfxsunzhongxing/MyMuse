"""Pair six completed PG batches with the worker samples, without Docker access.

This evidence can validate database counters and Windows process working
sets. It cannot make claims about cgroup OOMs, limits or physical I/O.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from run_million import paths
from score_capacity import check
from verify_batches import application_digest, memory, memory_kind, SHARED_KIND
from verify_local_probe import validate
from verify_million import read_json

KIND = "mymuse.million.pg-worker-only.v1"


def binding(frame):
    return {k:frame[k] for k in ("stage","revision","sha256")}


def verify_samples(frames, report, certificate):
    check(set(report) == {"kind","application","measurements","dockerCounters"}
          and report["kind"] == KIND and report["application"] == certificate
          and report["dockerCounters"] is False and len(report["measurements"]) == len(frames) == 6,
          "Expected six PG and worker samples without Docker")
    samples = [r["worker"] for r in report["measurements"]]
    shared = memory_kind(samples) == SHARED_KIND
    for frame, row in zip(frames, report["measurements"], strict=True):
        check(frame["completed"] is True and row == dict(binding(frame), worker=row["worker"]),
              "Mismatched worker stage or log")
        memory(row["worker"], shared=shared)


def verify(blob, report):
    doc = read_json(blob)
    validate(doc)
    verify_samples(doc["postgres"], report, application_digest(blob))


def collect(folder, blob):
    doc = read_json(blob)
    validate(doc)
    data = []
    for path, frame in zip(paths(folder, doc["first"])[0], doc["postgres"], strict=True):
        check(not path.with_suffix(".meter.json").exists(), "Use verify_batches for Docker runs")
        check(frame["stage"] == path.stem and sha256(path.read_bytes()).hexdigest() == frame["sha256"],
              "Different probe name or source")
        sample = read_json(path.with_suffix(".memory.json").read_bytes())
        data.append(dict(binding(frame), worker=sample))
    result = dict(kind=KIND, application=application_digest(blob), measurements=data,
                  dockerCounters=False)
    verify(blob, result)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("application", type=Path)
    p.add_argument("workers", type=Path)
    p.add_argument("--raw", type=Path)
    args = p.parse_args()
    blob = args.application.read_bytes()
    if args.workers.exists():
        doc = read_json(args.workers.read_bytes())
        verify(blob, doc)
        if args.raw:
            check(doc == collect(args.raw, blob), "Different worker samples")
    elif args.raw:
        doc = collect(args.raw, blob)
        with args.workers.open("x", encoding="utf8") as f:
            json.dump(doc, f, indent=2, allow_nan=False)
            f.write("\n")
    else:
        p.error("Provide --raw to create worker evidence")
    print("Verified 6 PG and worker batches. No Docker counters.")
