"""Reconcile the paired retrieval, scope and PostgreSQL measurements."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from score_disambiguation import ordinary, repeated
from score_raw_pairs import compare
from score_stability import burst
from score_stale import grade
from prepare_stale import require


def transfer(folder, name):
    raw = (folder / f"{name}.json").read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    rows = data.pop("results")
    extended = name.startswith("transfer")
    count = 16 if extended else 12
    signature = ("c9033e732fcb60e2b96abd7d324770815992344885c57d2be19ac96a41b74df6"
                 if extended else "eacef820ddad5614ce60008892eccdbbac0d1a607f3714810ea8ddb30abba370")
    require(data["casesHash"] == signature and len(rows) == count
            and 2*count <= data["calls"] <= 4*count and all(
                len(pair) == 2 and all(len(d) == 2 and all(type(v) is bool for v in d)
                                       for d in pair) for pair in rows), "Invalid contrast panel")
    return dict(**data, digest=sha256(raw).hexdigest(), n=count,
                missed=[i for i, (r, _) in enumerate(rows) if not r[0]],
                controlAlerts=[i for i, (_, r) in enumerate(rows) if r[0]],
                otherAlerts=[[i,j] for i,pair in enumerate(rows)
                             for j,r in enumerate(pair) if r[1]])


def load_results(logs):
    cells = {}
    for n in range(6110, 6114):
        path = logs / f"burst{n}.json"
        data = json.loads(path.read_bytes())
        cfg = data["config"]
        v = burst(path)
        phases = v["writePhases"]
        level = data["results"]["writeHeavy"]["levels"][0]
        require(data["revision"] == "991bd5126d1e02f2581c10d3af38875b97dcfd1d"
                and data["ann"] == "mock" and cfg["consumerWorkers"] == 4
                and cfg["warmupMs"] == 10000 and v["durationMs"] == 60000
                and cfg["rateLimit"] == 0 and phases["grouping"]
                and 0 < phases["postgresCommit"]["count"] < v["factsAccepted"]
                and not level["database"]["deadlocks"] and not level["backlog"]["end"],
                "Unexpected load cell")
        cells[n] = dict(**v, revision=data["revision"], config=cfg,
                        packedByRunPlan=n in (6111,6112))
    require(len({v["log"] for v in cells.values()}) == 4, "Duplicate burst")
    return cells


def lineage_bound(path):
    # Only an audit of the fixed synthetic panel. Never used by the ranker.
    from score_raw_pairs import HASHES
    raw = path.read_bytes()
    require(sha256(raw).hexdigest() == HASHES["1m"], "Unexpected question set")
    groups = {}
    for line in raw.splitlines():
        q = json.loads(line)
        if q["category"] != "dependency":
            continue
        inquiry = tuple(q[k] for k in ("query", "owner", "agentId", "validAt", "knownAt"))
        seen = groups.setdefault(inquiry, set())
        keys = {v["key"] for v in q["allowedVersions"]}
        require(len(keys) == 2 and not seen.intersection(keys), "Shared evidence")
        seen.update(keys)
    return dict(questions=sum(len(keys)//2 for keys in groups.values()),
                differentInputs=len(groups), deterministicFirst=len(groups),
                deterministicCompleteAtEight=sum(min(4,len(keys)//2) for keys in groups.values()))


def summarize(root, questions):
    logs, stale = root/"localReports", root/"stale-v1"
    baseline, sql = ordinary(logs, 6002)
    boots = {json.loads((logs/f"local-raw{i}.jsonl").read_bytes())["after"]["boot"]
             for i in (6002,6101,6102,6103)}
    require(len(boots) == 1, "Mismatched PostgreSQL boots")
    ranks = {}
    for n in (6101,6102,6103):
        path, stats = ordinary(logs,n)
        r = compare(baseline, path)
        r["baseline"]["sql"] = sql
        r["candidate"]["sql"] = stats
        ranks[n] = r
    contrasts = {name:transfer(stale,name) for name in
                 [*(f"transfer31{i}" for i in "abcdefgh"),*(f"zh31{i}" for i in "abcd")]}
    variants = ["30z","31a","31b","31c","31d"]
    panels = repeated(stale,[(f"h{k}",f"h{k}-repeat") for k in variants])
    small = {f"{part}{k}": grade(stale / f"{part}{k}.jsonl")
             for part in "dv" for k in variants}
    for k in variants:
        trials = panels["h"+k]["trials"]
        require(len({t["build"] for t in trials + [small["d"+k],small["v"+k]]}) == 1,
                "Different code across panels")
    for variant, pair in zip("abcd", ("ab","cd","ef","gh")):
        build = contrasts["zh31"+variant]["build"]
        require(all(contrasts["transfer31"+t]["build"] == build for t in pair),
                "Mixed contrast versions")
        expected = panels["h31"+variant]["trials"][0]["build"]
        # A added the bilingual fixture after the first public run.
        require(build == expected or (variant == "a" and
                build == "2976723d720e4ac69337c3b7ff2bbc342edbf47c" and
                expected == "a21a72d2f80f80d39c4a9c65fcf9e15c1f8fc886"),
                "Mismatched variant")
    require(ranks[6102]["candidate"]["build"]["revision"] == contrasts["zh31c"]["build"],
            "Mixed second-run builds")
    require(ranks[6103]["candidate"]["build"]["revision"] ==
            "67bf46e3d24caef38e784d13a773f0042d01fe65", "Unexpected final ranker")
    return dict(lineageBound=lineage_bound(questions), retrieval=ranks, scopes=contrasts, panels=panels, small=small,
                writes=load_results(logs))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root", type=Path)
    cli.add_argument("questions",type=Path)
    args = cli.parse_args()
    print(json.dumps(summarize(args.root,args.questions), indent=2, allow_nan=False))
