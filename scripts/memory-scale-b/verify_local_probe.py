"""Verify PG-only repeat evidence, separate from Docker/cgroup acceptance."""
import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path

from run_million import paths
from score_capacity import check, digest, numbers
from verify_million import (collect_application, read_json, validate_application,
                            verify_retraction)

FORMAT = "mymuse.million.pg-only.v1"
MINIMUM_FREE_MIB = {"1m": 4096, "100kv4": 2560, "10k": 2048}
COUNTERS = ("temp_bytes", "idx_blks_read", "idx_blks_hit")
SAMPLE = {"lists", "bytes", "boot", "at", "deadlocks", *COUNTERS}


def validate_frames(frames, first, revision, hashes, measured):
    check(len(frames) == 6, "Need six fresh PG probes")
    validate_prefix(frames, first, revision, hashes, measured)


def validate_prefix(frames, first, revision, hashes, measured):
    check(1 <= len(frames) == len(hashes) <= 6, "Bad resume boundary")
    raw = paths(Path(), first)[0][:len(frames)]
    session = digest(frames[0]["session"])
    previous = None
    for index, (record, path, source) in enumerate(zip(frames, raw, hashes, strict=True)):
        expected = dict(kind="pg-only-v1", session=session, revision=revision, size="1m",
                        completed=True, stage=path.stem, sha256=source)
        check(set(record) == set(expected) | {"before", "after"} and
              record["completed"] is True and all(record[k] == v for k,v in expected.items()),
              "Missing, mixed or out-of-order PG evidence")
        for point in (record["before"], record["after"]):
            check(set(point) == SAMPLE, "Unexpected PG data")
            numbers(point, ("lists", "bytes", "deadlocks", *COUNTERS))
            when = datetime.fromisoformat(point["at"])
            boot = datetime.fromisoformat(point["boot"])
            check(boot.tzinfo and when.tzinfo and boot < when and point["lists"] == 1536
                  and point["bytes"] > 0, "Unexpected index or server timestamp")
            if previous:
                check(when > datetime.fromisoformat(previous["at"])
                      and all(point[k] == previous[k] for k in ("boot","deadlocks"))
                      and all(point[k] >= previous[k] for k in COUNTERS),
                      "Overlap, reset, restart or deadlock")
            previous = point
        if index == 2:
            check(isinstance(measured, datetime) and measured.tzinfo and
                  datetime.fromisoformat(record["before"]["at"]) <= measured <=
                  datetime.fromisoformat(record["after"]["at"]), "HTTP outside its PG window")


def validate(doc):
    check(doc["format"] == FORMAT and doc["hostCounters"] is False, "Evidence type mismatch")
    hashes = validate_application(doc)
    http = doc["capacity"]["http"]
    verify_retraction(doc["retraction"], http["visible"])
    frames = doc["postgres"]
    validate_frames(frames, doc["first"], doc["capacity"]["build"]["revision"],
                    hashes, datetime.fromisoformat(http["at"]))
    # JSONL from the probe has a fixed insertion order and Windows text newline.
    encoded = [json.dumps(r, allow_nan=False).encode() for r in frames]
    check(doc["pgDigest"] in {sha256(nl.join(encoded)+nl).hexdigest() for nl in (b"\n", b"\r\n")},
          "PG journal digest mismatch")


def collect(folder, first, session):
    doc = collect_application(folder, first)
    journal = (folder / f"local-six{first}.jsonl").read_bytes()
    frames = [read_json(line) for line in journal.splitlines()]
    doc.update(format=FORMAT, hostCounters=False, postgres=frames, pgDigest=sha256(journal).hexdigest())
    validate(doc)
    from run_local_probe import origin
    verified, original = origin(session)
    start = frames[0]["before"]
    check(frames[0]["session"] == original and start["boot"] == verified["boot"]
          and datetime.fromisoformat(start["at"]) > datetime.fromisoformat(verified["at"]),
          "PG does not match the supplied Docker session")
    return doc


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="Public summary, or private report directory with --first/--session")
    parser.add_argument("--first", type=int)
    parser.add_argument("--session", type=int)
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if opts.first is None and opts.session is None and opts.out is None:
        validate(read_json(opts.path.read_bytes()))
    elif opts.first and opts.session and opts.out:
        result = collect(opts.path, opts.first, opts.session)
        with opts.out.open("x", encoding="utf8") as out:
            json.dump(result, out, indent=2, allow_nan=False)
            out.write("\n")
    else:
        parser.error("Use a public summary or supply --first, --session and --out together")
    print("Validated all six application stages and PostgreSQL counters (no live host telemetry)")
