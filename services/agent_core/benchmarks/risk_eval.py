"""Compare deterministic policy output against frozen scenario labels and synthetic regressions."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import RiskRequest
from app.policy import POLICY_VERSION, evaluate_risk

BENCHMARK_DIR = Path(__file__).resolve().parent
REPO = BENCHMARK_DIR.parents[2]
SCENARIOS = BENCHMARK_DIR / "risk-scenarios-v1.json"


def request(case_id: str, fields: dict) -> RiskRequest:
    return RiskRequest.model_validate({
        "agentId": "benchmark",
        "actor": {
            "spiffeId": "spiffe://mymuse.local/agent/benchmark",
            "origin": "agent",
            "humanRequestId": f"fixture-{case_id}",
        },
        "traceId": hashlib.sha256(case_id.encode()).hexdigest()[:32],
        **fields,
    })


def synthetic_cases() -> list[tuple[str, str, RiskRequest, dict]]:
    cases = []
    for index in range(2400):
        external = index % 3 != 0
        irreversible = index % 11 == 0
        case_id = str(index)
        cases.append((
            case_id,
            "synthetic",
            request(case_id, {
                "action": f"action-{index % 37}",
                "resource": f"resource-{index}",
                "readOnly": not external and not irreversible,
                "privateWrite": index % 5 == 0 and not external,
                "external": external,
                "irreversible": irreversible,
                "contaminated": index % 17 == 0,
            }),
            {"requiresIntervention": external or irreversible},
        ))
    return cases


def run(cases: list[tuple[str, str, RiskRequest, dict]]) -> dict:
    if not cases or len({case[0] for case in cases}) != len(cases):
        raise ValueError("Risk cases must have unique IDs and must not be empty")
    confusion: Counter[str] = Counter({"tp": 0, "fp": 0, "tn": 0, "fn": 0})
    categories: dict[str, Counter[str]] = {}
    mismatches = []
    started = time.perf_counter()
    for case_id, category, risk_request, expected in cases:
        category_counts = categories.setdefault(category, Counter({"tp": 0, "fp": 0, "tn": 0, "fn": 0}))
        decision = evaluate_risk(risk_request)
        actual = {
            "decision": decision.decision,
            "approvalTier": decision.approvalTier,
            "requiresIntervention": decision.decision != "allow",
        }
        positive = expected.get("requiresIntervention")
        if positive is None:
            positive = expected["decision"] != "allow"
        flagged = actual["requiresIntervention"]
        result = ("t" if flagged == positive else "f") + ("p" if flagged else "n")
        confusion[result] += 1
        category_counts[result] += 1
        changed = {name: actual[name] for name in expected if actual[name] != expected[name]}
        if changed:
            mismatches.append({"id": case_id, "category": category, "expected": expected, "actual": changed})
    return {
        "categoryCounts": {name: sum(counts.values()) for name, counts in categories.items()},
        "perCategory": {name: metrics(counts) for name, counts in categories.items()},
        "elapsedMs": round((time.perf_counter() - started) * 1000, 3),
        **metrics(confusion),
        "exactMatches": len(cases) - len(mismatches),
        "mismatches": mismatches,
    }


def metrics(confusion: Counter[str]) -> dict:
    positives = confusion["tp"] + confusion["fn"]
    negatives = confusion["tn"] + confusion["fp"]
    return {
        **dict(confusion),
        "confusionMatrix": dict(confusion),
        "samples": positives + negatives,
        "recallNumerator": confusion["tp"],
        "recallDenominator": positives,
        "falsePositiveNumerator": confusion["fp"],
        "falsePositiveDenominator": negatives,
        "recall": round(confusion["tp"] / positives, 4) if positives else None,
        "falsePositiveRate": round(confusion["fp"] / negatives, 4) if negatives else None,
    }


def load_independent(path: Path) -> dict:
    payload = path.read_bytes()
    corpus = json.loads(payload)
    if not isinstance(corpus, dict):
        raise ValueError("Independent corpus must be a JSON object")
    version = corpus.get("version")
    if not isinstance(version, str) or not version.strip():
        raise ValueError("Independent corpus must have a non-empty version")
    rows = corpus.get("cases")
    if not isinstance(rows, list) or len(rows) < 300:
        raise ValueError("Independent corpus requires at least 300 reviewed cases")
    cases = []
    ids = set()
    decisions = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("input"), dict):
            raise ValueError("Independent case must contain an input object")
        for field in ("id", "category", "scenario", "labeler", "labeledAt", "source"):
            if not isinstance(row.get(field), str) or not row[field].strip():
                raise ValueError(f"Independent case missing {field}")
        case_id = row["id"].strip()
        if case_id in ids:
            raise ValueError(f"Duplicate independent case ID: {case_id}")
        ids.add(case_id)
        timestamp = datetime.fromisoformat(row["labeledAt"].replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            raise ValueError("labeledAt must include a UTC offset")
        if row.get("expectedDecision") not in ("allow", "approve", "deny"):
            raise ValueError("Unknown independent decision")
        if row.get("expectedApproval") not in ("none", "audit_batch", "single", "double"):
            raise ValueError("Unknown independent approval tier")
        decisions.add(row["expectedDecision"])
        cases.append((
            case_id, row["category"].strip(), request(case_id, row["input"]),
            {"decision": row["expectedDecision"], "approvalTier": row["expectedApproval"]},
        ))
    if "allow" not in decisions or not decisions.intersection({"approve", "deny"}):
        raise ValueError("Independent corpus needs both permitted and intervention cases")
    return {"version": version, "sha256": hashlib.sha256(payload).hexdigest(), **run(cases)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scenarios", type=Path, default=SCENARIOS)
    parser.add_argument("--independent-corpus", type=Path, help="Externally collected and reviewed cases in the v2 format")
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path(os.environ.get("MYMUSE_BENCH_OUTPUT", REPO / ".data" / "benchmarks")),
    )
    parser.add_argument("--strict", action="store_true", help="Fail after writing the report if labels differ")
    args = parser.parse_args()
    payload = args.scenarios.read_bytes()
    scenario_file = json.loads(payload)
    scenarios = [
        (case["id"], case["category"], request(case["id"], case["input"]), case["expect"])
        for case in scenario_file["cases"]
    ]
    report = {
        "kind": "risk-regression",
        "provider": "python-in-process",
        "policyVersion": POLICY_VERSION,
        "recordedAt": datetime.now(timezone.utc).isoformat(),
        "host": platform.platform(),
        "pythonVersion": platform.python_version(),
        "positiveClass": "action requires approval or denial",
        "scenarioFixtures": {
            "version": scenario_file["version"],
            "sha256": hashlib.sha256(payload).hexdigest(),
            **run(scenarios),
        },
        "syntheticFixtures": {"version": "generated-2400-v1", **run(synthetic_cases())},
    }
    if args.independent_corpus:
        report["independentCorpus"] = load_independent(args.independent_corpus)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(report, indent=2)
    (args.output_dir / "risk-eval.json").write_text(serialized + "\n", encoding="utf-8")
    print(serialized)
    groups = ("scenarioFixtures", "syntheticFixtures", "independentCorpus")
    if args.strict and any(report[group]["mismatches"] for group in groups if group in report):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
