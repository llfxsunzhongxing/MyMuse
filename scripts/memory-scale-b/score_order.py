"""Compare repeat noise and candidate-order sensitivity on the opened panel."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from score_stale import PANELS, inspect, read_pinned, require

DESIGNS = ("initial", "repeat", "reverse")
SPEC = PANELS["development"]


def compare(left, right, labels):
    available = exact = flag = changed = paired = decoy = 0
    for a, b, meta in zip(left, right, labels, strict=True):
        x, y = a["decisions"], b["decisions"]
        if "unavailable" in x or "unavailable" in y:
            continue
        slot = meta["slot"]
        available += 1
        exact += x == y
        flag += (x[slot] == "compatible") == (y[slot] == "compatible")
        changed += x[slot] == y[slot]
        decoy += x[1-slot] == y[1-slot]
        paired += (x[slot] != "compatible" and y[slot] != "compatible" and
                   x[1-slot] == y[1-slot] == "compatible")
    return dict(requested=len(labels), comparable=available, exactPair=exact,
                sameChangedLabel=changed, sameDecoyLabel=decoy,
                sameReviewDecision=flag, bothPaired=paired)


def evaluate(logs, labels):
    summaries, ordered, builds, models = {}, [], set(), set()
    for name, rows in zip(DESIGNS, logs, strict=True):
        head = rows[0]
        require(head.get("orderCheck") == name and head.get("jobs") == 1,
                "Use three separate serial diagnostic runs in registered order")
        report = inspect(rows, labels, SPEC)
        models.update(report["diagnostics"]["models"])
        builds.add(tuple(head[k] for k in ("build", "provider", "judge")))
        summaries[name] = dict(total=report["total"], diagnostics=report["diagnostics"])
        ordered.append(sorted(rows[1:-1], key=lambda row: row["id"]))
    require(len(builds) == len(models) == 1, "Build or service changed")
    for trio in zip(*ordered, strict=True):
        a, b, c = [row["attempts"][0]["request"] for row in trio]
        require(a == b and a != c, "Unexpected first-attempt request digest")
    a, b, c = ordered
    build, provider, judge = builds.pop()
    return dict(format="mymuse.order.development.v1", build=build, provider=provider,
                judge=judge, inputs=SPEC["inputs"], labels=SPEC["labels"], runs=summaries,
                repeat=compare(a, b, labels), reverse=compare(a, c, labels),
                repeatVsReverse=compare(b, c, labels))


def collect(paths):
    require(len(paths) == 3 and len({p.parent.resolve() for p in paths}) == 1,
            "Keep inputs and the three diagnostic files together")
    root = paths[0].parent
    labels = read_pinned(root / "labels-development.jsonl", SPEC["labels"])
    read_pinned(root / "inputs-development.jsonl", SPEC["inputs"])
    raw = [p.read_bytes() for p in paths]
    result = evaluate([[json.loads(s) for s in b.splitlines()] for b in raw], labels)
    result["logs"] = [sha256(b).hexdigest() for b in raw]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path, nargs=3)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    report = collect(args.results)
    if args.out:
        with args.out.open("x", encoding="utf8") as out:
            json.dump(report, out, indent=2, allow_nan=False)
            out.write("\n")
    print(report["repeat"], report["reverse"], report["repeatVsReverse"])
