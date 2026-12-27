"""Summarize aborted local probes without exposing text or exception details.

Only partial journals can enter this report. Never combine unfinished ranks
with a complete run. Database cancellation is a signal, not a root cause.
"""
import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re

from score_capacity import BGE, check, digest, numbers
from verify_million import read_json, resource

FORMAT = "mymuse.interrupted-retrieval.v1"
SIGNAL = b"Vector SQL failure "
CANDIDATE_TIMEOUT = "AppError: 本次查阅超时，请补充编号、日期或更具体的关键词。".encode()
PG = ("idx_blks_read", "idx_blks_hit", "deadlocks", "temp_bytes")
HOST = ("refaults", "deviceReadBytes", "memoryMaxEvents", "oomKills")


def difference(a, b, fields):
    check(a["boot"] == b["boot"] and datetime.fromisoformat(a["at"]) < datetime.fromisoformat(b["at"]),
          "Counters across different lifetimes")
    return numbers({k: b[k] - a[k] for k in fields}, fields)


def check_missing_tail(row):
    # Killing the synthetic worker can leave a connection in PostgreSQL
    # just long enough to fail the final idle check. No delta is available.
    check(row.get("outcome") == "pressure-no-pg-tail" and row["postgres"] is None
          and "docker" not in row and "phases" not in row and "workers" in row,
          "Incomplete closing sample is not a measured interval")
    s = row["workers"]
    numbers(s, ("samples", "startFreeMiB", "minFreeMiB", "startCommitMiB",
                "minCommitMiB", "consecutiveBelow256", "nodePeakWorkingSetMiB",
                "bgePeakWorkingSetMiB"))
    check(s["samples"] > 0 and s["startFreeMiB"] >= 512 and s["startCommitMiB"] >= 3072
          and s["startFreeMiB"] >= s["minFreeMiB"]
          and s["startCommitMiB"] >= s["minCommitMiB"]
          and s["consecutiveBelow256"] <= s["samples"]
          and (s["minFreeMiB"] < 256) == (s["consecutiveBelow256"] > 0)
          and (s["minFreeMiB"] < 192 or s["minCommitMiB"] < 1536
               or s["consecutiveBelow256"] >= 4
               or s["nodePeakWorkingSetMiB"] + s["bgePeakWorkingSetMiB"] > 768),
          "Missing stop signal for unmeasured PG tail")


def summarize(folder, journal):
    frames = [read_json(line) for line in journal.read_bytes().splitlines()]
    check(frames and frames[-1]["completed"] is False and all(r["completed"] is True for r in frames[:-1]),
          "Only accept a stopped batch")
    frame = frames[-1]
    stage = frame["stage"]
    check(frame["kind"] == "pg-only-v1" and frame["size"] == "1m"
          and re.fullmatch(r"(cues|quality|http|dialogue|clues|occupied)[0-9]{1,8}", stage),
          "Unexpected stage")
    raw = (folder / (stage+".log")).read_bytes()
    lines = raw.splitlines()
    # Dialogue and clarification print only progress before a failed
    # request. Their provenance is the same run's completed quality header.
    prefix = []
    if journal.stem.startswith("local-six"):
        from run_million import paths
        first = int(journal.stem[len("local-six"):])
        keys = paths(folder, first)[0]
        check(0 < len(frames) <= len(keys), "Wrong six-stage prefix")
        for i, r in enumerate(frames):
            check(r["stage"] == keys[i].stem and r["session"] == frame["session"]
                  and r["revision"] == frame["revision"] and
                  r["before"]["boot"] == frame["before"]["boot"], "Unmatched stopped stage")
            if i < len(frames)-1:
                source = sha256(keys[i].read_bytes()).hexdigest()
                check(source == r["sha256"], "Modified prefix log")
                prefix.append(source)
        intro = read_json(keys[0].read_bytes().splitlines()[0])
    else:
        check(len(frames) == 1 and stage.startswith(("cues","quality")), "Not a single probe")
        intro = read_json(lines[0])
    check(intro["stage"] == "start" and intro["build"]["revision"] == frame["revision"]
          and intro["model"] == BGE and intro["build"]["probes"] == 48
          and intro["build"]["candidates"] == 128, "Unregistered probe")
    row = dict(stage=stage, priorLogs=prefix, revision=digest(frame["revision"], 40), completed=False,
               source=sha256(raw).hexdigest(), session=digest(frame["session"]),
               postgres=difference(frame["before"], frame["after"], PG) if "after" in frame else None,
               sql=[])
    for line in lines:
        if line.startswith(SIGNAL):
            event = read_json(line[len(SIGNAL):])
            check(event["path"] in ("control", "live") and type(event["cancelled"]) is bool,
                  "Invalid vector SQL failure signal")
            row["sql"].append(dict(path=event["path"], cancelled=event["cancelled"],
                                   **numbers(event, ("index", "ms"))))
    # A candidate timeout is an application 503, not a vector SQL event.
    # Classify only the static, typed failure in its own bounded lookup.
    if (CANDIDATE_TIMEOUT in lines and b"  status: 503" in lines
            and any(b"at async boundedCandidates (" in line for line in lines)):
        row["lookup"] = {"phase":"candidates", "status":503}
    if stage.startswith("cues"):
        for line in lines:
            if line.startswith(b'{"stage":"incomplete",') or line.startswith(b'{"stage":"failed",'):
                event = read_json(line)
                phases = {}
                for step in event["phases"]:
                    k, state = step["phase"], step["outcome"]
                    check(k in ("visibility", "retired", "vector", "candidates") and k not in phases
                          and state in ("ok", "cancelled", "failed"), "Unrecognized phase")
                    phases[k] = dict(outcome=state, **numbers(step, ("ms",), allow_float=True))
                row.update(outcome=event["stage"], phases=phases)
    worker = folder / (stage+".memory.json")
    if worker.exists() and worker.stat().st_size:
        sample = read_json(worker.read_bytes())
        row["workers"] = numbers(sample, ("samples", "startFreeMiB", "minFreeMiB",
                                         "bgePeakWorkingSetMiB", "nodePeakWorkingSetMiB"))
        if sample.get("profile") == "shared-host-v1":
            row["workers"].update(numbers(sample, ("startCommitMiB", "minCommitMiB",
                                                   "consecutiveBelow256")))
    meter = folder / (stage+".meter.json")
    if "after" not in frame:
        check(not meter.exists() and not row.get("outcome"), "Conflicting interruption records")
        row["outcome"] = "pressure-no-pg-tail"
        check_missing_tail(row)
    if meter.exists():
        data = read_json(meter.read_bytes())
        check(data["completed"] is False and data["stage"] == stage
              and data["revision"] == row["revision"], "Unexpected completed resource record")
        a, b = resource(data["before"]), resource(data["after"])
        check(a["boot"] == frame["before"]["boot"] and
              datetime.fromisoformat(a["at"]) <= datetime.fromisoformat(frame["before"]["at"]) and
              datetime.fromisoformat(frame["after"]["at"]) <= datetime.fromisoformat(b["at"]),
              "Host window mismatch")
        check(a["limit"] == b["limit"], "Container changed during failed probe")
        row["docker"] = dict(limit=a["limit"], **difference(a, b, HOST))
    return row


def verify(report, session, revision, *, complete=()):
    # A complete prefix of an interrupted run still belongs to that run.
    # Do not recycle its measurements as part of the successful repeat.
    seen = {digest(s) for s in complete}
    check(len(seen) == len(complete), "Repeated completed measurement")
    rows = report["attempts"]
    check(report["kind"] == FORMAT and rows and len({r["stage"] for r in rows}) == len(rows)
          and len({digest(r["source"]) for r in rows}) == len(rows), "Wrong or repeated stop")
    for r in rows:
        check(r["completed"] is False and r["session"] == session
              and re.fullmatch(r"(cues|quality|http|dialogue|clues|occupied)[0-9]{1,8}", r["stage"]),
              "Wrong origin or outcome")
        digest(r["revision"], 40)
        prior = r["priorLogs"]
        kind = r["stage"].rstrip("0123456789")
        offsets = {"cues": (0,), "quality": (0, 1), "http": (2,),
                   "dialogue": (3,), "clues": (4,), "occupied": (5,)}
        check(len(prior) in offsets[kind], "Missing or unexpected prefix logs")
        sources = {digest(s) for s in prior} | {r["source"]}
        check(len(sources) == len(prior)+1 and seen.isdisjoint(sources),
              "Repeated interrupted measurement or reused completed log")
        seen.update(sources)
        if r["postgres"] is None or r.get("outcome") == "pressure-no-pg-tail":
            check_missing_tail(r)
        else:
            numbers(r["postgres"], PG)
        if "docker" in r:
            numbers(r["docker"], ("limit", *HOST))
        if "phases" in r:
            check(r["outcome"] in ("incomplete", "failed"), "Completion in partial journal")
            for key, step in r["phases"].items():
                check(key in ("visibility", "retired", "vector", "candidates") and
                      step["outcome"] in ("ok", "failed", "cancelled"), "Invalid phase")
                numbers(step, ("ms",), allow_float=True)
        if "lookup" in r:
            check(r["lookup"] == dict(phase="candidates", status=503), "Unexpected lookup failure")
        for s in r["sql"]:
            numbers(s, ("index", "ms"))
            check(s["path"] in ("control", "live") and type(s["cancelled"]) is bool,
                  "Invalid failure event")
    check(any(r["revision"] == revision and any(s["cancelled"] for s in r["sql"]) for r in rows),
          "Missing cancelled candidate probe")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path)
    p.add_argument("journals", nargs="+", help="Basenames of the incomplete journals")
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    check(all(re.fullmatch(r"local-(?:development|holdout|six|raw)[0-9]{1,8}\.jsonl", f)
              for f in args.journals), "Use journal basenames only")
    attempts = [summarize(args.folder, args.folder / f) for f in args.journals]
    result = dict(kind=FORMAT, attempts=attempts)
    if args.out.exists():
        check(result == read_json(args.out.read_bytes()), "Aborted probe log changed")
    else:
        with args.out.open("x", encoding="utf8") as f:
            json.dump(result, f, indent=2, allow_nan=False)
            f.write("\n")
    print("Recorded incomplete probes", len(attempts))
