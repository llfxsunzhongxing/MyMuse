"""Recompute the Dec 28 aggregates from private logs. No text or credentials exported."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from prepare_stale import require
from score_raw_pairs import compare, records_from_log
from score_stale import grade, read_pinned

LABELS = "d8128b268cd8f7d548b7c07a89bb24997c37635bd854934a4d3e230e7e182730"
QUESTIONS = "e1b37830980e5e2fc034d6e1ebdac7b59b0ed25acca3ab17fdbd9e202a7248d4"
RUNNER = "7566f0c0940a9e30d70fb6c4d1df70454ed4395a20c83b7c3ce825ff22fdb863"


def check_sql(vector, n):
    require(vector["count"] >= n and not any(vector[k] for k in
            ("failures", "cancellations", "unbudgeted")), "Incomplete vector probe")


def dated(path, labels, questions, model):
    raw = path.read_bytes()
    head, *rows, end = records_from_log(raw)
    require(head["stage"] == "start" and head["part"] == "dated"
            and head["runner"] == RUNNER and head["facts"] == 1000000
            and head["model"] == model and head["labels"] == LABELS
            and head["questions"] == QUESTIONS and end["stage"] == "end"
            and head["n"] == end["targets"] == len(rows) == 256, "Wrong dated panel")
    first = hits = invalid = 0
    for i, (row, label, q) in enumerate(zip(rows, labels, questions, strict=True)):
        require(row["id"] == q["id"] == i, "Changed question order")
        if not q["question"]:
            require(row["stage"] == "invalid-question" and "keys" not in row, "Invalid scored")
            invalid += 1
            continue
        keys = row["keys"]
        require(row["stage"] == "prediction" and len(set(keys)) == len(keys) <= 8, "Bad ranks")
        first += keys[:1] == [label["key"]]
        hits += label["key"] in keys
    check_sql(end["vectorSql"], 256-invalid)
    return dict(log=sha256(raw).hexdigest(), build=head["build"], invalid=invalid,
                n=256, first=first, hits=hits, sql=end["vectorSql"])


def burst(path):
    raw = path.read_bytes()
    result = json.loads(raw)["results"]["writeHeavy"]
    level, = result["levels"]
    require(result["reconcileOk"] and level["concurrency"] == 32
            and level["writeLatency"]["count"] == level["factsAccepted"]
            and not level["consumerErrors"] and not any(v for k, v in
            level["statuses"].items() if k != "ok"), "Write probe failed")
    return dict(log=sha256(raw).hexdigest(), reconcile=True, **{key: level[key] for key in
                ("durationMs", "factsAccepted", "readLatency", "writeLatency", "writePhases", "statuses")})


def cold(folder, n):
    meta = json.loads((folder / f"cold{n}.json").read_bytes())
    raw = (folder / f"cold{n}.log").read_bytes()
    result = json.loads(raw)
    times = result["times"]
    require(meta["exit"] == meta["sharedBlocks"] == 0 and
            meta["pages"]["bytes"] > 8*2**30 and meta["pages"]["resident"] < 1024
            and len(times) == 24 and all(t >= 0 for t in times), "Invalid cold run")
    check_sql(result["vector"], 24)
    return dict(**meta, log=sha256(raw).hexdigest(), model=result["model"],
                preparedMs=result["prepared"], vector=result["vector"],
                wavesMaxMs=[max(times[i:i+8]) for i in range(0, 24, 8)])


def collect(folder, trials):
    logs = folder / "localReports"
    data = folder / "dated-v1"
    labels = read_pinned(data / "labels-dated.jsonl", LABELS)
    questions = read_pinned(data / "repaired-dated/questions.jsonl", QUESTIONS)
    raw = compare(logs / "quality5280.log", logs / "quality5803.log")
    panels = {}
    for name in ["results-blind1", "h28base", *sorted(p.stem for p in
                  (folder / "stale-v1").glob("[dhv]28[a-f].jsonl"))]:
        result = grade(folder / "stale-v1" / (name + ".jsonl"))
        panels[name] = {k: result[k] for k in ("panel", "build", "logSha256", "total", "diagnostics")}
    require(set(panels) == {"results-blind1", "h28base", "h28a", "h28d", "h28f",
                            *("d28" + c for c in "abcdef"), *("v28" + c for c in "acdef")},
            "Incomplete regression history")
    dated_runs = [dated(logs / f"cues{n}.log", labels, questions, raw["candidate"]["model"])
                  for n in (5801, 5802)]
    require(dated_runs[0]["build"]["revision"].startswith("eb361e5") and
            dated_runs[1]["build"] == raw["candidate"]["build"] and
            raw["baseline"]["build"]["revision"].startswith("7a3f0f0") and
            raw["candidate"]["build"]["revision"].startswith("f5d030b"), "Unexpected revisions")
    replicas = {n: cold(logs, n) for n in trials}
    require(len(set(r["log"] for r in replicas.values())) == len(trials) and
            all(r["model"] == raw["candidate"]["model"] for r in replicas.values()), "Copy mismatch")
    return dict(raw=raw, staleRegression=panels, labels=LABELS, questions=QUESTIONS,
                dated=dated_runs,
                writes={n: burst(logs / f"burst{n}.json") for n in range(5810, 5814)},
                cold=replicas)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("trials", type=int, nargs="+")
    args = parser.parse_args()
    print(json.dumps(collect(args.folder, args.trials), indent=2, allow_nan=False))
