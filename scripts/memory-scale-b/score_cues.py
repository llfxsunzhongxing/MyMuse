"""Offline scoring for the cue challenge. No network or model calls.

Inputs and labels are locked separately. Failed authoring remains a miss in
the requested denominator. The author is never the relevance judge.
"""
import argparse
from collections import Counter
from hashlib import sha256
import json
import math
from pathlib import Path
import re

from prepare_cues import DOMAINS, SIZES
from prepare_stale import require
from score_stale import checked_int, read_pinned

PINS = {
    "development": {
        "labels": "0d2f7624cb001ed0c9ea18cfbf62c7b0dac23a69da9e5d673b8d38db1fbf7bea",
        "n": 128,
        "source": "dde713e2e58e98494ab8557aaeb468a4ccb5addcf140c8bb8388f61493ba5178",
        "issues": [
            "3d1fe163b5e2f0b646d661869b1e3960475b07fcf84beaeaa21a252cd4e40441",
            "fcd2c0ce06aff1a5be2dde68e735128ec18fd319ea99dc8e7166c94a15027e8c",
            "1f8ccaf93c3e44ec05376eea7c54417399cb65638ee7f3477163981a21f1934c"
        ]
    },
    "holdout": {
        "labels": "82816b91ad9cd76aa1ac8a001dde889df63351b1a2fed04f6bc83b7c901b8680",
        "n": 256,
        "source": "2f2ed3de9de45e76e10563b414a9ae519f473edc9b156ad38968262c77e1f308",
        "issues": [
            "4908957e1549636046441f0b5bfd1d572e8fc19b9fffac5c706900be7d8a2c76",
            "6219d2c29efda6d2293f60dd5ddc1e79ae7f2514a9fec72d220d7daec6d73f37",
            "c3ed746fad2f0e0ddae49eaaec7b9beab60175f480c7f64878a7c7039d0ef373"
        ]
    }
}
AUTHORS = [
    [
        "a6fdd061688f5571689562762b2f6d320e64c31f1ea8085c39eae56d6e27d75f",
        "9c02af97065f7d6b9a02b2bcd6a919db05587d61121e73b73d2a88143af26915",
        "21dc63beb65484a6d1c99be4277324511e227254c17c6ac1de1c75c9d0c9d0ed"
    ],
    [
        "7756a15d124a85f80be5a819a9936a9f821401f11418a1ffdb89b73ccfc00d0b",
        "9c02af97065f7d6b9a02b2bcd6a919db05587d61121e73b73d2a88143af26915",
        "a21d0b231d1149edf2ab322f7cf7304278ec8c7f0bbbfb99b3c7479f41f99303"
    ],
    [
        "7eb081c26b89b817c731df0a30d9eb5665c8a8e3e707b1c0d053fdab3009b42f",
        "b1b2ede6d7b8a03e089e5857e31849ddfab091c3286e854875dd8eea5b9b07fd",
        "5eab436928c5085dd8e96fc7d2ed008561f94c553dfefc293c27952a1ecdf38c"
    ]
]
STAGES = ("rewrite", "fixed", "final")


def identifier(s, n=64):
    return isinstance(s, str) and bool(re.fullmatch("[0-9a-f]{"+str(n)+"}", s))


def validate_sets(folder):
    pools = []
    for part, spec in PINS.items():
        source = read_pinned(folder / f"source-{part}.jsonl", spec["source"])
        labels = read_pinned(folder / f"labels-{part}.jsonl", spec["labels"])
        require(len(source) == len(labels) == spec["n"] and
                Counter(l["domain"] for l in labels) ==
                {domain: SIZES[part] for domain in DOMAINS}, "Panel changed")
        pools.append({field: {v[field] for v in labels}
                      for field in ("key", "revision", "topic", "template")})
        pools[-1]["text"] = {r["text"] for r in source}
    for field in pools[0]:
        require(pools[0][field].isdisjoint(pools[1][field]), "Shared field: " + field)


def author(folder, part):
    spec = PINS[part]
    previous, summaries = None, []
    for number, stage in enumerate(STAGES):
        path = folder / f"{stage}-{part}"
        head = json.loads((path / "version.json").read_bytes())
        require([head[k] for k in ("author", "guard", "prompt")] == AUTHORS[number] and
                head["model"] == "deepseek-chat" and head["source"] == spec["source"] and
                head["split"] == part and head["n"] == spec["n"] and
                head.get("previous") == (spec["issues"][number-1] if number else None),
                "Unexpected question author")
        questions = read_pinned(path / "questions.jsonl", spec["issues"][number])
        require(len(questions) == spec["n"], "Truncated author output")
        cost, statuses, models = Counter(), Counter(), Counter()
        history = sha256()
        for i, row in enumerate(questions):
            raw = (path / f"{i}.json").read_bytes()
            history.update(raw)
            item = json.loads(raw)
            require(row["id"] == i == item["id"] and item["question"] == row["question"],
                    "Wrong question")
            attempts = item["attempts"]
            if previous and previous[i]["question"] is not None:
                require(not attempts and row == previous[i], "An issued question was replaced")
                continue
            require(1 <= len(attempts) <= 3, "Invalid attempt count")
            for j, attempt in enumerate(attempts):
                state = attempt["state"]
                require(identifier(attempt["digest"]) and
                        re.fullmatch(r"accepted|invalid|transport|http-\d{3}", state) and
                        ((state == "accepted") ==
                         (j == len(attempts) - 1 and row["question"] is not None)),
                        "Bad generation ledger")
                statuses[state] += 1
                if state in ("invalid", "accepted"):
                    usage = attempt["usage"]
                    require(set(usage) == {"input", "cache", "output"} and
                            all(checked_int(x) for x in usage.values()) and
                            usage["cache"] <= usage["input"] and
                            re.fullmatch(r"deepseek-(?:chat|flash|v4(?:\.1)?-flash)(?:-[a-z0-9.-]+)?",
                                         attempt["model"]), "Bad billing entry")
                    models[attempt["model"]] += 1
                    cost.update(usage)
        summaries.append(dict(stage=stage, model=dict(models), calls=sum(statuses.values()),
                              bill=dict(cost), statuses=dict(statuses),
                              issued=sum(v["question"] is not None for v in questions),
                              ledger=history.hexdigest(), questions=spec["issues"][number]))
        previous = questions
    return previous, summaries


def result(items):
    t = sorted(r["elapsed"] for r in items if r["elapsed"] is not None)
    def p(x):
        return round(t[math.ceil(len(t)*x)-1], 3) if t else None
    return dict(n=len(items), issued=len(t), first=sum(v["rank"] == 1 for v in items),
                hit=sum(v["rank"] > 0 for v in items),
                strictFirst=sum(v["rank"] == 1 and not v["clarify"] for v in items),
                strictHit=sum(v["rank"] > 0 and not v["clarify"] for v in items),
                abstained=sum(v["empty"] for v in items),
                clarify=sum(v["clarify"] for v in items), p50Ms=p(.5), p95Ms=p(.95), p99Ms=p(.99))


def inspect(log, questions, targets, part):
    head, *rows, tail = log
    s = PINS[part]
    require(head["stage"] == "start" and tail["stage"] == "end" and
            head["part"] == part == tail["part"] and
            head["questions"] == s["issues"][-1] and head["labels"] == s["labels"] and
            head["n"] == tail["targets"] == len(rows) == len(questions) == len(targets) == s["n"]
            and head["facts"] == 1_000_000, "Substitution or incomplete run")
    require(identifier(head["runner"]) and identifier(head["build"]["revision"], 40)
            and identifier(head["build"]["searchHash"]), "Unbound ranker")
    verified, outcomes = {label["key"] for label in targets}, []
    for i, (r, q, t) in enumerate(zip(rows, questions, targets, strict=True)):
        require(checked_int(r["id"]) and r["id"] == i == q["id"], "Mixed input order")
        if q["question"] is None:
            require(r["stage"] == "invalid-question", "Unexpected author substitution")
            outcomes.append(dict(domain=t["domain"], rank=0, empty=False, clarify=False, elapsed=None))
            continue
        require(r["stage"] == "prediction" and type(r["clarify"]) is bool and
                type(r["elapsed"]) in (float, int) and math.isfinite(r["elapsed"]) and
                r["elapsed"] >= 0, "Incomplete prediction")
        for keys in (r["keys"], r["uncertain"]):
            require(type(keys) is list and len(set(keys)) == len(keys) <= 8 and
                    all(type(k) is str and k for k in keys), "Invalid candidate set")
            verified.update(keys)
        require(not r["uncertain"] or r["clarify"], "Concealed ambiguity")
        pos = r["keys"].index(t["key"])+1 if t["key"] in r["keys"] else 0
        outcomes.append(dict(domain=t["domain"], rank=pos, empty=not r["keys"],
                             clarify=r["clarify"], elapsed=r["elapsed"]))
    require(tail["verified"] == len(verified), "Missing visibility check")
    sql = tail["vectorSql"]
    require(all(checked_int(sql[k]) and not sql[k] for k in
                ("cancellations", "failures", "controls", "unbudgeted"))
            and checked_int(sql["count"]) and 0 < sql["count"] <= 2*len(rows)
            and 0 <= sql["p50"] <= sql["p95"] <= sql["p99"] <= sql["max"] < math.inf,
            "Incomplete vector SQL diagnostics")
    require(all(checked_int(r["freeMiB"]) for r in rows if r["stage"] == "prediction"),
            "Missing host samples")
    return outcomes


# Accept the first instrumented development runner for historic evidence only.
RUNNER = "4cc2e546a4ba453597d4481d28297ec6fa62cb25cfd845bcef4cc97d30c21012"
LEGACY = "8cafe2d69bc0d44be4b16c542b9f15673f681e0ed09f9acc2b710139d1ea79c8"
# Unmodified main (1616714) and the intermediate list-only control predate phase events.
ORIGINAL = "0087f2941c845bd6e29448e842131be1c02674c0a5a5659e41addeca991c7c3b"
BASELINE = "70dea6864922e52906a525c45853d3bd1a12d1a501a8f937b5bb33e2d0fe0694"
BGE = "d428de4fa22599a07eb3ed7bea96e9f816b6f3b04940eb61a992e69a7b3bd7fd"


def timings(entries):
    head = entries[0]
    require(head["model"] == BGE and head["build"]["backend"] == "ivfflat"
            and head["build"]["probes"] == 48 and head["build"]["candidates"] == 128
            and head["build"]["exact"] is False, "Different database plan")
    if head["runner"] == LEGACY:
        require(head["part"] == "development", "Only the fixed runner may see holdout")
        return None
    require(head["runner"] in (RUNNER, "7566f0c0940a9e30d70fb6c4d1df70454ed4395a20c83b7c3ce825ff22fdb863"), "Unknown cue trial protocol")
    original = head["build"]["searchHash"] in (ORIGINAL, BASELINE)
    stats = {}
    for row in entries[1:-1]:
        if row["stage"] != "prediction":
            continue
        events = row["phases"]
        if original:
            require(events == [], "Unexpected baseline diagnostics")
            continue
        # The live corpus has no identifier in these raw questions.
        require(sorted(e["phase"] for e in events) ==
                ["candidates", "retired", "vector", "visibility"], "Missing or repeated phase")
        for event in events:
            x = event["ms"]
            require(event["outcome"] == "ok" and set(event) == {"phase", "outcome", "ms"}
                    and type(x) in (float, int) and math.isfinite(x)
                    and 0 <= x <= row["elapsed"] + .001, "Invalid timing")
            stats.setdefault(event["phase"], []).append(x)
    return {k: dict(n=len(t), p50=sorted(t)[math.ceil(len(t)*.5)-1],
                    p95=sorted(t)[math.ceil(len(t)*.95)-1], max=max(t))
            for k, t in stats.items()} or None


def check_order(trials):
    """Chronological run numbers are not a safe proxy for the control."""
    sources = [trial["build"]["searchHash"] for trial in trials]
    require(sources, "Missing cue trials")
    if ORIGINAL in sources and len(set(sources)) > 1:
        require(sources[0] == ORIGINAL and ORIGINAL not in sources[1:],
                "Supply the original control first, then candidate logs. Do not sort by run number.")


def grade(folder, part, logs):
    validate_sets(folder)
    questions, authoring = author(folder, part)
    targets = read_pinned(folder / f"labels-{part}.jsonl", PINS[part]["labels"])
    trials, all_results, identifiers = [], [], set()
    for path in logs:
        raw = path.read_bytes()
        digest = sha256(raw).hexdigest()
        require(digest not in identifiers, "Reused log")
        identifiers.add(digest)
        entries = [json.loads(v) for v in raw.splitlines()]
        head = entries[0]
        rows = inspect(entries, questions, targets, part)
        all_results.append(rows)
        trials.append(dict(build=head["build"], model=head["model"], sha256=digest,
                           runner=head["runner"], verified=entries[-1]["verified"],
                           vectorSql=entries[-1]["vectorSql"], timing=timings(entries),
                           minFreeMiB=min(v["freeMiB"] for v in entries if v["stage"] == "prediction"),
                           total=result(rows),
                           domains={d: result([r for r in rows if r["domain"] == d]) for d in DOMAINS}))
    def environment(trial):
        return [trial["runner"], trial["model"],
                {k: v for k, v in trial["build"].items() if k not in ("revision", "searchHash")}]
    check_order(trials)
    require(all(environment(t) == environment(trials[0]) for t in trials), "Different environment")
    changes = {}
    for metric, f in (("first", lambda x: x == 1), ("hit", lambda x: x > 0)):
        before = {i for i, v in enumerate(all_results[0]) if f(v["rank"])}
        after = {i for i, v in enumerate(all_results[-1]) if f(v["rank"])}
        changes[metric] = dict(kept=len(before & after), lost=len(before-after), gained=len(after-before))
    return dict(kind="synthetic-cues-v1", part=part, panel=PINS[part], authoring=authoring,
                trials=trials, paired=changes)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("folder", type=Path)
    p.add_argument("part", choices=PINS)
    p.add_argument("logs", nargs="+", type=Path,
                   help="Original control first for comparisons, or repeated logs of the same build")
    p.add_argument("--out", type=Path)
    a = p.parse_args()
    report = grade(a.folder, a.part, a.logs)
    if a.out:
        with a.out.open("x", encoding="utf8") as f:
            json.dump(report, f, indent=2, allow_nan=False)
            f.write("\n")
    print(json.dumps([t["total"] for t in report["trials"]]))
    print(json.dumps(report["paired"]))
