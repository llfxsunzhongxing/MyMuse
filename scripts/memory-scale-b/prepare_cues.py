"""Pin the source before creating separate blind Chinese retrieval probes.

Only use the synthetic benchmark folder. No DB, customer data or network.
Topic AND template families are disjoint across the two panels.
"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
from heapq import heappush, heapreplace
import json
from pathlib import Path
import re

from prepare_stale import lines, require

SOURCE = "fe8bf29ddf0720f43276cab041425d16ea1e008a993c292aaabad4d2b166b7cf"
PRIMARY = "a41890ebb6f3bf4dadad3622622e66a51cb69d19d14b52aab02e62a373f1f460"
TAG = "capacity-1000000-s20261221.jsonl"
DOMAINS = ("schedule", "expense", "travel", "project", "health", "family", "shopping", "learning")
SIZES = {"development": 16, "holdout": 32}
FORBIDDEN = re.compile(r"(?i)[a-z]{2}-20\d\d-\d{5}")
DATE = re.compile(r"20\d\d-\d\d-\d\d")
AMOUNT = re.compile(r"(?<!\d)\d{2,}(?:\.\d+)?\s*元")


def score(part):
    return int(sha256(("cue-v3/"+part).encode()).hexdigest(), 16)


def split(field, value):
    return "development" if score(field+"/"+value) % 2 == 0 else "holdout"


def pick(folder):
    questions = (folder / ("scoped-queries-" + TAG)).read_bytes()
    require(sha256(questions).hexdigest() == PRIMARY, "Expected fixed old panel")
    seen = {r["key"] for line in questions.splitlines()
            for s in ("allowedVersions", "mustExcludeVersions")
            for r in json.loads(line)[s]}
    digest, pools, count = sha256(), defaultdict(list), Counter()
    i = 0
    with (folder / ("corpus-" + TAG)).open("rb") as f:
        for i, line in enumerate(f, 1):
            digest.update(line)
            if i > 1_000_000 or (b'"lengthBucket":"short"' not in line
                                and b'"lengthBucket":"medium"' not in line):
                continue
            record = json.loads(line)
            if (record["owner"] != "scale-user" or record["agentId"] != "default"
                    or record["status"] != "active" or record["revision"] != 1 or record["validUntil"]
                    or record["depends"] or record["suspends"] or record["factKey"] in seen
                    or record.get("intentionalNearDuplicate")):
                continue
            # Hide business IDs. Sample by content (one usable date or amount)
            # and never send the title, topic, template, aliases or any ID.
            value = FORBIDDEN.sub("某单号", record["value"])
            if not (DATE.search(value) or AMOUNT.search(value)) or len(value) > 180:
                continue
            topic = record["topic"]
            template = record["templateId"]
            part = split("topic", topic)
            if split("template", template) != part:
                continue
            domain = record["domain"]
            require(record["id"] == "r" + str(i).zfill(6), "Sequence changed")
            label = dict(key=record["factKey"], revision=i, topic=topic, template=template,
                         domain=domain, valueHash=sha256(record["value"].encode()).hexdigest())
            ticket = -score(str(i))
            entry = (ticket, i, {"text": value}, label)
            pool = pools[part, domain]
            count[part, domain] += 1
            if len(pool) < SIZES[part] * 3:
                heappush(pool, entry)
            elif ticket > pool[0][0]:
                heapreplace(pool, entry)
    require(i == 1_001_000 and digest.hexdigest() == SOURCE, "Wrong synthetic corpus")
    unique, panels = set(), {}
    for part, n in SIZES.items():
        selected = []
        for domain in DOMAINS:
            portion = []
            for item in sorted(pools[part, domain], reverse=True):
                if item[2]["text"] not in unique:
                    unique.add(item[2]["text"])
                    portion.append(item)
                if len(portion) == n:
                    break
            require(len(portion) == n, f"Need {domain} in {part} ({count[part, domain]})")
            selected.extend(portion)
        selected.sort(key=lambda x: score("mix/"+str(x[1])))
        panels[part] = lines([r[2] for r in selected]), lines([r[3] for r in selected])
    return panels


def build(folder, dest):
    result = pick(folder)
    dest.mkdir(parents=True, exist_ok=False)
    meta = {"version": 1, "corpus": SOURCE, "oldPanel": PRIMARY, "panels": {}}
    for part, (seeds, labels) in result.items():
        (dest / f"source-{part}.jsonl").write_bytes(seeds)
        (dest / f"labels-{part}.jsonl").write_bytes(labels)
        meta["panels"][part] = dict(n=SIZES[part]*len(DOMAINS), source=sha256(seeds).hexdigest(),
                                    labels=sha256(labels).hexdigest())
    (dest / "panel.json").write_bytes(lines([meta]))
    return meta


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.dest)))
