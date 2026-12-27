"""Check six non-overlapping Docker windows and local worker memory samples.

This file accompanies a validated local-probe report. No gaps between batches
are represented as a load test. Measurements are read-only and use no APIs.
"""
import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path

from run_million import paths
from score_capacity import check, numbers
from verify_local_probe import MINIMUM_FREE_MIB, validate
from verify_million import checked_windows, read_json

KIND = "mymuse.million.batch-meters.v1"
SHARED_KIND = "mymuse.million.batch-meters.shared.v1"
MEMORY = ("samples", "startFreeMiB", "minFreeMiB", "bgePeakWorkingSetMiB", "nodePeakWorkingSetMiB")
COUNTERS = {"indexHits": "idx_blks_hit", "indexReads": "idx_blks_read", "tempBytes": "temp_bytes"}


def application_digest(blob):
    # Public JSON is checked out with eol=lf. Private trial digests remain
    # byte-exact, but a Windows text-mode save must survive a clean checkout.
    return sha256(blob.replace(b"\r\n", b"\n")).hexdigest()


def memory(sample, shared=False):
    keys = set(MEMORY)
    if shared:
        extra = ("startCommitMiB", "minCommitMiB", "consecutiveBelow256")
        keys.update((*extra, "profile"))
        limits = numbers(sample, extra)
        check(sample.get("profile") == "shared-host-v1" and limits["startCommitMiB"] >= 3072
              and limits["startCommitMiB"] >= limits["minCommitMiB"] >= 1536
              and limits["consecutiveBelow256"] <= min(3, sample["samples"])
              and (limits["consecutiveBelow256"] > 0) == (sample["minFreeMiB"] < 256),
              "Shared-host pressure limits or counters invalid")
    values = numbers(sample, MEMORY)
    check(set(sample) == keys and min(values.values()) > 0
          and values["startFreeMiB"] >= (512 if shared else MINIMUM_FREE_MIB["1m"])
          and values["startFreeMiB"] >= values["minFreeMiB"] >= (192 if shared else 512)
          and min(values["bgePeakWorkingSetMiB"],values["nodePeakWorkingSetMiB"]) >= 16
          and values["bgePeakWorkingSetMiB"] + values["nodePeakWorkingSetMiB"] <= 768,
          "Invalid working sets")
    return sample


def memory_kind(samples):
    # A host can report much more commit headroom than physical free memory.
    # Never publish that as a 4 GiB cold-start admission.
    profiles = {s.get("profile") for s in samples}
    check(profiles in ({None}, {"shared-host-v1"}), "Unknown or mixed memory policy")
    return SHARED_KIND if "shared-host-v1" in profiles else KIND


def paired(frame, meter):
    check(frame["stage"] == meter["stage"] and meter["completed"] is True and
          frame["revision"] == meter["revision"], "Mixed batches")
    a, b = meter["before"], meter["after"]
    check(datetime.fromisoformat(a["at"]) <= datetime.fromisoformat(frame["before"]["at"])
          < datetime.fromisoformat(frame["after"]["at"]) <= datetime.fromisoformat(b["at"]),
          "PG run outside resource window")
    for side, point in (("before", a), ("after", b)):
        pg = frame[side]
        check(point["boot"] == pg["boot"] and point["deadlocks"] == pg["deadlocks"]
              and point["indexBytes"] == pg["bytes"] and point["lists"] == pg["lists"],
              "Changed fixture within batch")
        check(all(a[k] <= pg[v] <= b[k] for k, v in COUNTERS.items()), "Counters out of range")


def verify(blob, report):
    doc = read_json(blob)
    validate(doc)
    check(report["kind"] == memory_kind(report["windows"])
          and report["application"] == application_digest(blob),
          "Wrong application report")
    frames = doc["postgres"]
    windows = report["docker"]
    revision = doc["capacity"]["build"]["revision"]
    check(checked_windows(windows, revision, [r["stage"] for r in frames]) == windows,
          "Unexpected host fields")
    for frame, meter, sample in zip(frames, windows, report["windows"], strict=True):
        paired(frame, meter)
        memory(sample, report["kind"] == SHARED_KIND)


def collect(folder, blob):
    doc = read_json(blob)
    raw = paths(folder, doc["first"])[0]
    read = lambda suffix: [read_json(path.with_suffix(suffix).read_bytes()) for path in raw]
    samples = read(".memory.json")
    report = dict(kind=memory_kind(samples), application=application_digest(blob),
                  docker=read(".meter.json"), windows=samples)
    verify(blob, report)
    return report


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("application", type=Path)
    p.add_argument("meters", type=Path)
    p.add_argument("--raw", type=Path)
    args = p.parse_args()
    blob = args.application.read_bytes()
    if args.meters.exists():
        report = read_json(args.meters.read_bytes())
        verify(blob, report)
        if args.raw:
            check(report == collect(args.raw, blob), "Resource drift")
    elif args.raw:
        report = collect(args.raw, blob)
        with args.meters.open("x", encoding="utf8") as f:
            json.dump(report, f, indent=2, allow_nan=False)
            f.write("\n")
    else:
        p.error("Provide --raw to create a new summary")
    print("Verified six separate batches")
    for record, stats in zip(report["docker"], report["windows"], strict=True):
        print(record["stage"], stats)
