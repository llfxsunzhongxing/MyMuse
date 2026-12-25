"""Audit generated capacity/history labels against the independent time-aware resolver.

Streams the corpus, retaining probed keys, dependency edges and suspension sources only.
The generator uses namespaced business keys, not real contact or delivery addresses.
Outputs only counts and dataset hashes. No embeddings or model calls.
"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from exact_reference import scope_facts


def zone(record):
    return record["owner"], record["agentId"]


def identity(item):
    return item["id"], item["revision"], item.get("key", item.get("factKey"))


def check_rows(questions, records):
    """Validate answer membership at both times, separately from relevance ranking."""
    positive = {identity(v) for q in questions for v in q["allowedVersions"]}
    requested = {v["id"] for q in questions for v in q["allowedVersions"] + q["mustExcludeVersions"]}
    keys = {zone(q) + (v["key"],) for q in questions for v in q["allowedVersions"] + q["mustExcludeVersions"]}
    by_scope = defaultdict(list)
    by_id = {}
    active_numbers = defaultdict(set)
    counts, errors = Counter(), Counter()
    bait_numbers = set()
    for q in questions:
        if q["category"] == "cross-scope-bait":
            bait_numbers.update(re.findall(r"\b[A-Z]{2}-\d{4}-\d{5}\b", q["query"], re.ASCII))
    # The streaming pass keeps only pertinent records. Include all dependency
    # and suspension edges so we can fetch any referenced leaf in a second pass.
    missing = set()
    for r in records():
        owner = zone(r)
        key = owner + (r["factKey"],)
        if r["businessId"] in bait_numbers:
            active_numbers[owner].add(r["businessId"])
        if r["id"] in requested:
            if r["id"] in by_id:
                errors["duplicateId"] += 1
            by_id[r["id"]] = r
        for d in r["depends"]:
            missing.add(owner + (d["key"],))
        if r["depends"] or r["suspends"]:
            keys.add(key)
    keys.update(missing)
    for r in records():
        if zone(r) + (r["factKey"],) in keys:
            by_scope[zone(r)].append(r)
    errors["missingReference"] += len(requested - set(by_id))
    clocks = defaultdict(list)
    for q in questions:
        clocks[zone(q) + (q["validAt"], q["knownAt"])].append(q)
    for (owner, agent, valid, known), group in clocks.items():
        zone_id = owner, agent
        eligible = {identity(r) for r in scope_facts(by_scope, owner, agent, valid, known)}
        for q in group:
            counts[q["category"]] += 1
            want = {identity(v) for v in q["allowedVersions"]}
            avoid = {identity(v) for v in q["mustExcludeVersions"]}
            if bool(want) != q["answerable"] or want & avoid or len(want) != len(q["allowedVersions"]):
                errors["inconsistentLabel"] += 1
            # Similar-entity distractors may be visible in scope. They must
            # never be scored as the expected answer just because of that.
            if want - eligible:
                errors["invisiblePositive"] += 1
            if q["category"] in ("cross-scope-bait", "specified-date") and avoid & eligible:
                errors["visibleForbiddenVersion"] += 1
            chosen = []
            for entry in q["allowedVersions"] + q["mustExcludeVersions"]:
                r = by_id.get(entry["id"])
                if not r:
                    continue
                if identity(entry) != identity(r) or r["domain"] != entry["domain"]:
                    errors["referenceMismatch"] += 1
                bait = q["category"] == "cross-scope-bait"
                if (zone_id == zone(r)) == bait:
                    errors["authorityMismatch"] += 1
                if bait and (r["businessId"] in active_numbers[zone_id] or r["businessId"] not in q["query"]):
                    errors["ambiguousBait"] += 1
                if identity(entry) in want:
                    chosen.append(r)
            if any(not any(e in r["text"] or e == r["businessId"] for r in chosen) for e in q["requiredEvidence"]):
                errors["missingEvidence"] += 1
            if q["category"] == "dependency" and (
                len(chosen) != 2 or not any(dep["key"] == chosen[1]["factKey"] and
                dep["revision"] == chosen[1]["revision"] for dep in chosen[0]["depends"])
            ):
                errors["invalidEdge"] += 1
    errors["duplicateQueryId"] += len(questions) - len({q["id"] for q in questions})
    return {"questions": len(questions), "categories": dict(counts), "distinctVersions": len(positive),
            "uniqueContexts": len(clocks), "scopes": len({zone(q) for q in questions}),
            "violations": dict(+errors), "passed": not +errors}


def audit(path):
    if not re.fullmatch(r"corpus-(?:capacity|history)-\d+-s\d+\.jsonl", path.name):
        raise ValueError("Use generated fixtures only")
    manifest = json.loads(path.with_name(path.stem.replace("corpus-", "manifest-") + ".json").read_bytes())
    raw = path.with_name(path.name.replace("corpus-", "queries-")).read_bytes()
    if sha256(raw).hexdigest() != manifest["queriesSha256"]:
        raise ValueError("Probe digest mismatch")

    def rows():
        h = sha256()
        with path.open("rb") as f:
            for line in f:
                h.update(line)
                yield json.loads(line)
        if h.hexdigest() != manifest["corpusSha256"]:
            raise ValueError("Corpus digest mismatch")

    qs = [json.loads(line) for line in raw.splitlines()]
    if not qs or any(not q["knownAt"] or not q["validAt"] for q in qs):
        raise ValueError("Missing time axis")
    return {**{k: manifest[k] for k in ("version", "mode", "corpusSha256", "queriesSha256")},
            **check_rows(qs, rows)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("corpus", type=Path)
    args = parser.parse_args()
    result = audit(args.corpus)
    print(json.dumps(result))
    raise SystemExit(0 if result["passed"] else 1)
