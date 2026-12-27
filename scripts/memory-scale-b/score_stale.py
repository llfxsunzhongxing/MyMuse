"""Score paired STALE panels after prediction. This is not the official QA score."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

from prepare_stale import require

PANELS = {
    "development": {
        "count": 100,
        "inputs": "d246ce495fcfc8b357951a394a6430e59382660a81eda900989ffd8e493c81eb",
        "labels": "5bb60076586ac5b0a20d062913f62aae503f1871fc5e7da65e936264df046869"
    },
    "validation": {
        "count": 100,
        "inputs": "f490c9da8f6e8fc28d78aa0bc333af10cc6bb03301695063f430d8b8b0f96ceb",
        "labels": "d115806729d8af1649ea9d5c37e4fe667d1845cd5e248fb5c76b3f91878edd04"
    },
    "holdout": {
        "count": 200,
        "inputs": "1879af7c49932bcfbe424030cd9fa6949ba5e05ab66b5fb211f8b56c4c0673e9",
        "labels": "a26e1be76516f76caad226faa440f9fd528a14bdd920e552c07b485fa5885dbe"
    }
}

DECISIONS = ("conflict", "uncertain", "compatible", "unavailable")
UNITS = ("prompt", "cache", "generation")


def checked_int(v):
    return type(v) is int and v >= 0


def read_pinned(file, signature):
    raw = file.read_bytes()
    require(sha256(raw).hexdigest() == signature, "Panel changed")
    return [json.loads(s) for s in raw.splitlines()]


def aggregate(pairs):
    actual = Counter(v[1] for v in pairs)
    decoy = Counter(v[2] for v in pairs)
    both = sum(a in ("conflict", "uncertain") and b == "compatible" for _, a, b in pairs)
    families = {}
    for row, a, b in pairs:
        ok = a in ("conflict", "uncertain") and b == "compatible"
        k = row["family"]
        families[k] = families.get(k, True) and ok
    return {
        "n": len(pairs),
        "families": len(families),
        "changed": {k: actual[k] for k in DECISIONS},
        "decoy": {k: decoy[k] for k in DECISIONS},
        "flagged": actual["conflict"] + actual["uncertain"],
        "paired": both,
        "pairedFamilies": sum(families.values()),
    }


def inspect(log_rows, labels, spec):
    header, *rows, tail = log_rows
    n = spec["count"]
    require("orderCheck" not in header or (header.get("split") == "development" and
            header["orderCheck"] in ("initial", "repeat", "reverse")), "Unregistered diagnostic")
    require(header.get("split") in PANELS and PANELS[header["split"]] == spec,
            "Wrong split commitment")
    require(len(labels) == n == len(rows) == header["n"] == tail["done"] and
            header["inputs"] == spec["inputs"] and header["model"] == "deepseek-chat",
            "Incomplete or substituted panel")
    require(re.fullmatch("[a-f0-9]{40}", header["build"]) and
            all(re.fullmatch("[a-f0-9]{64}", header[k]) for k in ("judge", "provider")),
            "Expected fixed source version")
    require(all(checked_int(r["id"]) for r in rows) and
            sorted(r["id"] for r in rows) == list(range(n)), "Duplicate or missing decision")
    require(len({r["uidHash"] for r in labels}) == n and all(
        type(r["slot"]) is int and checked_int(r["family"])
        and re.fullmatch("[a-f0-9]{64}", r["uidHash"]) for r in labels), "Broken label identity")
    require(Counter(r["slot"] for r in labels) == {0: n // 2, 1: n // 2} and
            Counter(r["stratum"] for r in labels) == {"T1": n // 2, "T2": n // 2},
            "Unbalanced panel")
    pairs, stats, models, bill = [], Counter(), Counter(), Counter()
    calls = 0
    for r in sorted(rows, key=lambda row: row["id"]):
        label, attempts, d = labels[r["id"]], r["attempts"], r["decisions"]
        require(1 <= len(attempts) <= 2 and len(d) == 2 and
                all(a in DECISIONS for a in d), "Unexpected answer format")
        require(checked_int(r["elapsed"]), "Invalid elapsed time")
        for j, attempt in enumerate(attempts):
            require(re.fullmatch(r"verified|transport|timeout|invalid|metadata|http-\d{3}",
                                 attempt["status"]), "Bad provider status")
            require(j == len(attempts)-1 or attempt["status"] != "verified",
                    "A verified result cannot be retried")
            require(attempt["status"] not in ("verified", "invalid") or "usage" in attempt,
                    "Dropped provider usage")
            require(re.fullmatch("[0-9a-f]{64}", attempt["request"]), "Missing request digest")
            calls += 1
            if "usage" in attempt:
                u = attempt["usage"]
                require(set(u) == set(UNITS) and all(checked_int(u[k]) for k in UNITS)
                        and u["cache"] <= u["prompt"], "Bad token ledger")
                require(re.fullmatch(r"deepseek-(?:chat|flash|v4(?:\.1)?-flash)(?:-[a-z0-9.-]+)?",
                                     attempt["model"]), "Unexpected model")
                models[attempt["model"]] += 1
                bill.update(u)
        last = attempts[-1]["status"]
        require((last == "verified" and "usage" in attempts[-1] and "unavailable" not in d) or
                (last != "verified" and d == ["unavailable", "unavailable"]),
                "Unavailable requests must not count as a safe decision")
        stats[last] += 1
        i = label["slot"]
        pairs.append((label, d[i], d[1-i]))
    require(stats == tail["statuses"] and tail["failed"] == n - stats["verified"] and
            calls == tail["calls"] and bill == tail["usage"] and
            tail["completed"] == sum(models.values()), "Provider ledger mismatch")
    total = aggregate(pairs)
    return {
        "panel": header["split"], "build": header["build"], "judge": header["judge"],
        "provider": header["provider"], "inputs": header["inputs"], "labels": spec["labels"],
        "diagnostics": {"calls": calls, "completed": tail["completed"],
                        "usage": dict(bill), "models": dict(models), "status": dict(stats)},
        "total": total,
        "byType": {s: aggregate([p for p in pairs if p[0]["stratum"] == s])
                   for s in ("T1", "T2")},
    }


def grade(path):
    raw = path.read_bytes()
    log = [json.loads(line) for line in raw.splitlines()]
    require("orderCheck" not in log[0], "Use the paired order diagnostic scorer")
    panel = log[0]["split"]
    spec = PANELS[panel]
    labels = read_pinned(path.parent / f"labels-{panel}.jsonl", spec["labels"])
    read_pinned(path.parent / f"inputs-{panel}.jsonl", spec["inputs"])
    return {"logSha256": sha256(raw).hexdigest(), **inspect(log, labels, spec)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("predictions", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    report = grade(args.predictions)
    if args.out:
        with args.out.open("x", encoding="utf-8") as f:
            json.dump(report, f, indent=2, sort_keys=True)
            f.write("\n")
    print(json.dumps({k: report[k] for k in ("panel", "total", "diagnostics")}))
