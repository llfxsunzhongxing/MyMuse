"""Verify one admission fault and six same-build cross-process probes."""
import argparse
import json
from pathlib import Path

from score_capacity import check, digest
from score_hot_writes import pressure, process_trial
from verify_million import read_json


def check_public(row, label):
    if label == "raw":
        check(set(row) == {"kind","concurrency","abandoned","failures","recoveredRevision",
                           "parallelMs","events","outbox","wrong","revision","raw"} and
              set(row["failures"]["write/queue-wait"]) == {"count","maxMs"}, "Unexpected fault data")
        return
    keys = {"kind","ordered","workers","lanes","samples","total","elapsedMs","conflicts",
            "initialRejected","peakAttempts","consumers","watermark","replayed","verifiedKeys",
            "invalidAcks","revision","sha256"}
    if row["ordered"]:
        keys.add("pressure")
        state = row["pressure"]
        check(set(state) == {"independentMs","waitedMs","expiredCalls","recovered","n","bad",
                             "pool","repair"} and set(state["pool"]) == {"waitMs","abandoned","reacquired"},
              "Unexpected admission data")
    check(set(row) == keys, "Unexpected process data")


def verify(result, revision):
    digest(revision, 40)
    rows = result["trials"]
    check(result["kind"] == "background-admission-v1" and len(rows) == 6 and
          [r["ordered"] for r in rows] == [False]*3 + [True]*3, "Need three runs per path")
    seen = set()
    for row, label, score in [(result["fault"], "raw", pressure),
                              *((r, "sha256", process_trial) for r in rows)]:
        # The private recorder stores the aggregate as one Python JSON value.
        # Recreate those bytes before checking the digest and all invariants.
        check_public(row,label)
        payload = {k:v for k,v in row.items() if k != label}
        encoded = json.dumps(payload, allow_nan=False).encode()
        check(row["revision"] == revision and score(encoded) == row and row[label] not in seen,
              "Wrong version, altered or duplicated measurement")
        seen.add(row[label])


def combine(fault, paths):
    # Verify before opening the destination. Only these local aggregate files
    # are read. The service debug streams and database paths are not included.
    result = dict(kind="background-admission-v1", fault=pressure(fault.read_bytes()),
                  trials=[process_trial(p.read_bytes()) for p in paths])
    verify(result, result["fault"]["revision"])
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fault", type=Path)
    parser.add_argument("trials", type=Path, nargs=6, help="Three direct then three coordinated")
    parser.add_argument("--out", type=Path, required=True)
    a = parser.parse_args()
    evidence = combine(a.fault, a.trials)
    if a.out.exists():
        check(read_json(a.out.read_bytes()) == evidence, "Changed probe summary")
    else:
        with a.out.open("x", encoding="utf8") as dest:
            json.dump(evidence, dest, indent=2, allow_nan=False)
            dest.write("\n")
    for row in evidence["trials"]:
        print(row["ordered"], row["conflicts"], row["peakAttempts"], row["elapsedMs"])
