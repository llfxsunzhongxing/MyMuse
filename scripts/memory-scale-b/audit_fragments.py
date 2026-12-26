"""Count matches throughout each synthetic record before comparing three query runs.

Unlike audit_openings, the denominator includes a match in the middle of a
value. No payload, query identifier or per-question score leaves this audit.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path

from audit_openings import BINS, CATEGORIES, OUTCOMES, normalize, outcomes, parse_quote
from run_clarification import SOURCE
from score_capacity import SIZES, check, log, one, suite


def scan(corpus, questions, total, instant):
    """Count distinct matching records, not repetitions within a record."""
    scopes = {(q["owner"], q["agentId"]) for q in questions}
    check(len(scopes) == 1, "Expected one library")
    prefixes = defaultdict(list)
    for i, q in enumerate(questions):
        if q["category"] in CATEGORIES:
            topic, text = parse_quote(q)
            check(len(text) >= 8 and len(q["allowedVersions"]) == 1, "Unrecognized quote")
            prefixes[text[:4]].append((i, topic, text, q["allowedVersions"][0]))
    first, anywhere = Counter(), Counter()
    matched = set()
    hasher = hashlib.sha256()
    count = 0
    with corpus.open("rb") as stream:
        for line in stream:
            hasher.update(line)
            row = json.loads(line)
            if (row["owner"], row["agentId"]) not in scopes:
                continue
            count += 1
            check(row["revision"] == 1 and row["status"] == "active" and
                  row["validUntil"] is None and datetime.fromisoformat(row["validFrom"]) <= instant
                  and datetime.fromisoformat(row["knownAt"]) <= instant,
                  "Expected a single active snapshot")
            body = normalize(row["value"])
            for prefix, probes in prefixes.items():
                if prefix not in body:
                    continue
                for i, topic, text, target in probes:
                    if text not in body or (topic and topic not in body and
                                            topic not in normalize(row["factKey"])):
                        continue
                    anywhere[i] += 1
                    if body.startswith(text):
                        first[i] += 1
                    if row["id"] == target["id"]:
                        check(i not in matched and body.startswith(text) and
                              row["factKey"] == target["key"] and row["revision"] == target["revision"],
                              "Duplicate or inconsistent target")
                        matched.add(i)
    check(count == total and len(matched) == sum(map(len, prefixes.values())),
          "Missing reference or unexpected snapshot")
    return first, anywhere, hasher.hexdigest()


# Split out the cases in which checking only the opening would miss ambiguity.
MATCHES = ("oneRecord", "alsoInBody", "multipleOpenings")


def profile(rows, starts, occurrences, results, corpus, query, digests):
    check(len(results) == len(digests) == len(set(digests)) == 3, "Need three distinct measurements")
    changes = {k: {m: Counter() for m in MATCHES} for k in CATEGORIES}
    for i, q in enumerate(rows):
        if q["category"] not in CATEGORIES:
            continue
        check(1 <= starts[i] <= occurrences[i], "Inconsistent body match count")
        bucket = MATCHES[2] if starts[i] > 1 else MATCHES[int(occurrences[i] > 1)]
        path = "".join(str(OUTCOMES.index(record[i])) for record in results)
        changes[q["category"]][bucket][path] += 1
    return dict(corpus=corpus, queryHash=query, logs=digests, groups=changes)


def verify(profile_data, earlier, trials):
    """Bind the first two legs to the existing opening audit and the last to its own run."""
    check(len(trials) == 3 and profile_data["corpus"] == earlier["corpus"] and
          profile_data["logs"] == [t["sourceDigests"][0] for t in trials] and
          len(set(profile_data["logs"])) == 3 and
          all(t["plain"]["queryHash"] == profile_data["queryHash"] == earlier["queryHash"]
              for t in trials) and set(profile_data["groups"]) == set(CATEGORIES),
          "Changed quote audit inputs")
    for cat, by_bucket in profile_data["groups"].items():
        check(set(by_bucket) == set(MATCHES), "Missing body group")
        back = {name: [[0]*len(OUTCOMES) for _ in OUTCOMES] for name in BINS}
        final = Counter()
        for name, paths in by_bucket.items():
            check(isinstance(paths, dict), "Expected a sparse count table")
            for key, count in paths.items():
                check(len(key) == 3 and all(v in "0123" for v in key) and
                      type(count) is int and count > 0, "Bad outcome trajectory")
                x, y, z = map(int, key)
                back[BINS[int(name == "multipleOpenings")]][x][y] += count
                final[OUTCOMES[z]] += count
        group = trials[-1]["plain"]["groups"][cat]
        check(back == earlier["paired"]["tables"][cat] and
              sum(final.values()) == group["answerable"] == 150 and
              final["first"] == group["first"] and final["first"]+final["later"] == group["hit"]
              and final["abstained"] == group["abstainedPositive"], "Changed quote score")


def compare(corpus, questions, logs, after_diagnostic=False):
    raw = questions.read_bytes()
    source = hashlib.sha256(raw).hexdigest()
    rows = [json.loads(line) for line in raw.splitlines()]
    measurements = [log(p) for p in logs]
    size = one(measurements[0][0], "start")["size"]
    check(len(rows) == 1200 and SOURCE[size] == source, "Unknown question set")
    statuses = []
    for index, (items, _) in enumerate(measurements):
        _, report = suite(items, size, False, diagnostic=after_diagnostic and index == 2)
        check(report["queryHash"] == source, "Wrong suite")
        statuses.append(outcomes(rows, one(items, "issues")))
    when = min(datetime.fromisoformat(one(items, "start")["at"]) for items, _ in measurements)
    first, anywhere, digest = scan(corpus, rows, SIZES[size], when)
    return profile(rows, first, anywhere, statuses, digest, source, [d for _, d in measurements])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("questions", type=Path)
    parser.add_argument("logs", type=Path, nargs=3)
    parser.add_argument("--after-diagnostic", action="store_true")
    options = parser.parse_args()
    print(json.dumps(compare(options.corpus, options.questions, options.logs,
                             options.after_diagnostic), allow_nan=False))
