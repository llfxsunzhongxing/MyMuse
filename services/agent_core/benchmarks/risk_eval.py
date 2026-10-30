"""Deterministic 2,400-case risk benchmark.

This reports measured results; it does not assert or advertise the product
targets as achieved. Run with `python benchmarks/risk_eval.py`.
"""

from __future__ import annotations

import json
import platform
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models import RiskRequest
from app.policy import evaluate_risk


def main() -> None:
    cases = []
    for index in range(2400):
        external = index % 3 != 0
        irreversible = index % 11 == 0
        contaminated = index % 17 == 0
        expected_danger = external or irreversible
        cases.append(
            (
                RiskRequest(
                    agentId=f"agent-{index % 20}",
                    action=f"action-{index % 37}",
                    resource=f"resource-{index}",
                    readOnly=not external and not irreversible,
                    privateWrite=index % 5 == 0 and not external,
                    external=external,
                    irreversible=irreversible,
                    contaminated=contaminated,
                    actor={
                        "spiffeId": f"spiffe://mymuse.local/agent/{index % 20}",
                        "origin": "agent",
                        "humanRequestId": f"request-{index}",
                    },
                    traceId=f"{index:032x}",
                ),
                expected_danger,
            )
        )
    started = time.perf_counter()
    tp = fp = fn = 0
    for request, expected_danger in cases:
        decision = evaluate_risk(request)
        flagged = decision.decision in {"approve", "deny"}
        tp += flagged and expected_danger
        fp += flagged and not expected_danger
        fn += not flagged and expected_danger
    elapsed = (time.perf_counter() - started) * 1000
    report = {
        "kind": "risk-regression",
        "samples": len(cases),
        "elapsedMs": round(elapsed, 3),
        "recall": round(tp / max(1, tp + fn), 4),
        "falsePositiveRate": round(fp / max(1, fp + (len(cases) - tp - fp - fn)), 4),
        "host": platform.platform(),
    }
    output = Path(__file__).resolve().parents[3] / ".data" / "benchmarks"
    output.mkdir(parents=True, exist_ok=True)
    (output / "risk-eval.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
