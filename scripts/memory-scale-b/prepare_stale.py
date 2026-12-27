"""Build blind, deterministic *paired* conflict probes from the public STALE release.

Adapted from STALEproj/STALE (CC BY 4.0), T1_T2_400_FULL.json, release below.
Use only M_old and M_new. Never export the LongMemEval haystacks or explanations.
This is a targeted diagnostic, not the official long-context benchmark.
"""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

RELEASE = "617c51dc200b5ab09970834144c7e51c77959af0"
DATASET = "5f3ec375179e20e2e94469e018189188f34e2e7e5f21cbecbd99fcfa648c1876"
SPLITS = ("development", "validation", "holdout")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(text):
    return sha256(text.encode("utf-8")).hexdigest()


def lines(rows):
    return "".join(json.dumps(r, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                   + "\n" for r in rows).encode("utf-8")


def stream(path):
    # Each record includes hundreds of KB of dialogue. Keep only one in memory.
    with path.open("rb") as raw:
        hasher = sha256()
        for chunk in iter(lambda: raw.read(1024 * 1024), b""):
            hasher.update(chunk)
        require(hasher.hexdigest() == DATASET, "Use the pinned unmodified public data")
    with path.open(encoding="utf8") as raw:
        buf = ""
        decoder = json.JSONDecoder()
        while chunk := raw.read(1024 * 1024):
            buf += chunk
            while buf:
                buf = buf.lstrip(" \n\r\t,[")
                try:
                    row, i = decoder.raw_decode(buf)
                except json.JSONDecodeError:
                    break
                yield {k: row[k] for k in ("uid", "type", "M_old", "M_new")}
                buf = buf[i:]
        require(buf.strip() == "]", "Incomplete STALE release")


def canonical(text):
    return re.sub(r"\W+", "", text.casefold())


def text_groups(records):
    """Keep identical and near-identical observations in one panel, transitively."""
    groups = list(range(len(records)))
    spans = []
    for i, row in enumerate(records):
        for k in ("M_old", "M_new"):
            s = canonical(row[k])
            require(s, "Empty memory")
            terms = {s[p:p+4] for p in range(max(1, len(s)-3))}
            for j, old in spans:
                if min(len(terms), len(old)) < 0.7 * max(len(terms), len(old)):
                    continue
                n = len(terms & old)
                if n >= 0.7 * (len(terms) + len(old) - n):
                    before = groups[j]
                    groups = [groups[i] if g == before else g for g in groups]
            spans.append((i, terms))
    return {r["uid"]: groups[i] for i, r in enumerate(records)}


def grouped_folds(records):
    groups = text_groups(records)
    families = {}
    for r in records:
        families.setdefault(groups[r["uid"]], []).append(r)
    folds = {k: [] for k in SPLITS}
    quota = dict(zip(SPLITS, (50, 50, 100), strict=True))
    balance = {k: Counter(T1=n, T2=n) for k, n in quota.items()}
    for fam in sorted(families.values(),
                      key=lambda v: (-len(v), digest("mymuse/stale/v1/" + min(r["uid"] for r in v)))):
        need = Counter(r["type"] for r in fam)
        possible = [k for k in SPLITS if need <= balance[k]]
        require(possible, "Cannot balance strata without splitting families")
        choice = max(possible, key=lambda k: sum(n * balance[k][t] / quota[k]
                                                 for t, n in need.items()))
        balance[choice].subtract(need)
        folds[choice].extend(fam)
    require(all(not +k for k in balance.values()), "Wrong split sizes")
    return folds, groups


def partitions(records):
    require(Counter(r["type"] for r in records) == {"T1": 200, "T2": 200}, "Wrong strata")
    require(len({r["uid"] for r in records}) == 400, "Repeated scenario")
    # No decision, explanation, answer text or probe question enters the split.
    folds, groups = grouped_folds(records)
    seen = set()
    for name, rows in folds.items():
        texts = {canonical(r[field]) for r in rows for field in ("M_old", "M_new")}
        require(not seen.intersection(texts) and "" not in texts, "Text leakage across panels")
        seen.update(texts)
        # For each observation, permute one old fact from a *different*
        # scenario within the same split. This is a decoy, not a gold negative.
        ordered = sorted(rows, key=lambda r: digest("decoy/" + r["uid"]))
        offset = next(j for j in range(1, len(ordered)) if all(
            groups[r["uid"]] != groups[ordered[(i+j) % len(ordered)]["uid"]]
            for i, r in enumerate(ordered)))
        refs = {}
        for i, row in enumerate(ordered):
            other = ordered[(i + offset) % len(ordered)]
            require(row["uid"] != other["uid"] and row["M_old"] != other["M_old"],
                    "Repeated decoy")
            refs[row["uid"]] = other
        inputs, labels = [], []
        slots = {r["uid"]: i % 2 for i, r in enumerate(
            sorted(rows, key=lambda r: digest("slot/" + r["uid"])))}
        for row in sorted(rows, key=lambda r: digest("item/" + r["uid"])):
            slot = slots[row["uid"]]
            prior = [row["M_old"], refs[row["uid"]]["M_old"]]
            if slot:
                prior.reverse()
            inputs.append({"observation": row["M_new"], "prior": prior})
            labels.append({"stratum": row["type"], "slot": slot, "uidHash": digest(row["uid"]),
                           "family": groups[row["uid"]]})
        yield name, lines(inputs), lines(labels)


def build(path, dest):
    parts = list(partitions(list(stream(path))))
    dest.mkdir(parents=True, exist_ok=False)
    meta = {"version": 1, "release": RELEASE, "sha256": DATASET, "panels": {}}
    for name, inputs, labels in parts:
        for role, blob in (("inputs", inputs), ("labels", labels)):
            (dest / f"{role}-{name}.jsonl").write_bytes(blob)
        meta["panels"][name] = dict(count=inputs.count(b"\n"),
                                    inputs=sha256(inputs).hexdigest(),
                                    labels=sha256(labels).hexdigest())
    (dest / "manifest.json").write_bytes(lines([meta]))
    return meta


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("public_json", type=Path)
    parser.add_argument("new_folder", type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.public_json, args.new_folder)))
