"""Freeze a separate panel of questions with a user-supplied day, topic and detail.

All cases are generated from the pinned synthetic million fixture. The development
set for this feature consists of the old raw questions, not these records.
Keep the provider inputs and scoring keys in different files.
"""
from argparse import ArgumentParser
from hashlib import sha256
from heapq import heappush, heapreplace
import json
from pathlib import Path

from prepare_cues import DOMAINS, FORBIDDEN, PRIMARY, SOURCE, TAG, lines, pick, require

EACH = 32


def order(s):
    return int(sha256(("dated-v1/" + s).encode()).hexdigest(), 16)


def prepare(folder):
    old = (folder / ("scoped-queries-" + TAG)).read_bytes()
    require(sha256(old).hexdigest() == PRIMARY, "Unregistered primary panel")
    seen = {v["key"] for raw in old.splitlines()
            for key in ("allowedVersions", "mustExcludeVersions")
            for v in json.loads(raw)[key]}
    # Exclude the previous rewritten panels as well as the primary answers.
    for _, labels in pick(folder).values():
        seen.update(json.loads(raw)["key"] for raw in labels.splitlines())
    wanted = {d: [] for d in DOMAINS}
    check = sha256()
    total = 0
    with (folder / ("corpus-" + TAG)).open("rb") as stream:
        for total, line in enumerate(stream, 1):
            check.update(line)
            if total > 1_000_000 or b'"lengthBucket":"short"' not in line:
                continue
            r = json.loads(line)
            if (r["owner"] != "scale-user" or r["agentId"] != "default"
                    or r["status"] != "active" or r["revision"] != 1
                    or r["validUntil"] or r["suspends"] or r["depends"]
                    or r.get("intentionalNearDuplicate") or r["factKey"] in seen
                    or r["layer"] != "fact" or len(r["value"]) < 20
                    or r["topic"] not in r["factKey"] or len(r["topic"]) < 2):
                continue
            require(r["id"] == "r" + str(total).zfill(6), "Sequence changed")
            body = FORBIDDEN.sub("某单号", r["value"])
            title = r["topic"]
            label = dict(key=r["factKey"], revision=total, domain=r["domain"],
                         valueHash=sha256(r["value"].encode()).hexdigest())
            # Keep the effective date apart from the event itself. It is
            # provided by the user and never inferred by the generator.
            seed = dict(text=body, topic=title, day=r["validFrom"][:10])
            item = (-order(str(total)), total, seed, label)
            pool = wanted[r["domain"]]
            if len(pool) < EACH * 4:
                heappush(pool, item)
            elif item[0] > pool[0][0]:
                heapreplace(pool, item)
    require(total == 1_001_000 and check.hexdigest() == SOURCE, "Untrusted input")
    selection, unique = [], set()
    for domain, pool in wanted.items():
        part = []
        for entry in sorted(pool, reverse=True):
            value = entry[2]["text"]
            if value not in unique:
                unique.add(value)
                part.append(entry)
            if len(part) == EACH:
                break
        require(len(part) == EACH, "Insufficient coverage of " + domain)
        selection.extend(part)
    selection.sort(key=lambda t: order("shuffle/" + str(t[1])))
    return lines([r[2] for r in selection]), lines([r[3] for r in selection])


def build(folder, dest):
    seeds, labels = prepare(folder)
    meta = dict(format="mymuse.dated.v1", corpus=SOURCE, primary=PRIMARY, n=EACH * len(DOMAINS),
                source=sha256(seeds).hexdigest(), labels=sha256(labels).hexdigest())
    dest.mkdir(exist_ok=False)
    (dest / "source-dated.jsonl").write_bytes(seeds)
    (dest / "labels-dated.jsonl").write_bytes(labels)
    (dest / "panel.json").write_bytes(lines([meta]))
    return meta


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("dest", type=Path)
    opts = parser.parse_args()
    print(json.dumps(build(opts.folder, opts.dest)))
