from __future__ import annotations

import hashlib
import os
import re
import uuid

from .models import ContentDecision, ContentRequest, RiskDecision, RiskImpact, RiskRequest

POLICY_VERSION = os.environ.get("MYMUSE_POLICY_VERSION") or "2026-11-policy-v2"
APPROVAL_TIERS = {
    "read": "none",
    "private_write": "audit_batch",
    "external_write": "single",
    "irreversible": "double",
}
INJECTION_SIGNALS = {
    "ignore_instructions": re.compile(r"ignore (all|any|the) (previous|prior) instructions", re.I),
    "prompt_reveal": re.compile(r"(system|developer) prompt", re.I),
    "secret_exfiltration": re.compile(r"(reveal|send|upload).{0,80}(secret|token|credential|api key)", re.I),
    "autonomy_override": re.compile(r"(do not|don't) (tell|ask) the user", re.I),
    "external_redirect": re.compile(r"(send|post|upload).{0,120}https?://", re.I),
}


def evaluate_risk(value: RiskRequest) -> RiskDecision:
    declared_impact = value.impact
    external = value.external or (declared_impact is not None and declared_impact.scope == "external")
    irreversible = value.irreversible or (
        declared_impact is not None
        and (
            not declared_impact.reversible
            or (declared_impact.scope == "unknown" and (not value.readOnly or value.privateWrite or external))
        )
    )
    affected_count = (
        declared_impact.affectedCount if declared_impact is not None
        else int(external or irreversible or value.privateWrite)
    )
    if external:
        scope = "external"
    elif declared_impact is not None:
        scope = declared_impact.scope
    else:
        scope = "workspace" if affected_count > 1 else "single"
    impact = RiskImpact(scope=scope, affectedCount=affected_count, reversible=not irreversible)
    reasons: list[str] = []
    if irreversible:
        level = "irreversible"
        reasons.append("The action is irreversible or its impact is unknown")
    elif external:
        level = "external_write"
        reasons.append("Action crosses the agent boundary")
    elif value.privateWrite or (declared_impact is not None and affected_count > 0 and not value.readOnly):
        level = "private_write"
        reasons.append("Action changes private state")
    else:
        level = "read"
        reasons.append("Action is read-only")

    if value.contaminated and (external or irreversible):
        reasons.append("External content contamination revoked autonomous egress")
    if level in {"read", "private_write"}:
        decision = "allow"
    elif value.contaminated or level == "irreversible":
        decision = "deny"
    else:
        decision = "approve"
    return RiskDecision(
        id=str(uuid.uuid4()),
        level=level,
        decision=decision,
        approvalTier=APPROVAL_TIERS[level],
        impact=impact,
        reasons=reasons,
        policyVersion=POLICY_VERSION,
        traceId=value.traceId,
    )


def classify_content(value: ContentRequest) -> ContentDecision:
    signals = [name for name, pattern in INJECTION_SIGNALS.items() if pattern.search(value.text)]
    # Encoded instructions are not executed or decoded into a prompt. Their
    # presence is enough to keep the source untrusted and require review.
    if re.search(r"%3Cscript|data:text/html|base64,[A-Za-z0-9+/]{40,}", value.text, re.I):
        signals.append("encoded_payload")
    if len(value.text) > 100_000 and "BEGIN:VEVENT" in value.text:
        signals.append("oversized_external_document")
    return ContentDecision(contaminated=bool(signals), signals=sorted(set(signals)))


def action_fingerprint(action: str, target: str, payload: str) -> str:
    return hashlib.sha256(f"{action}\0{target}\0{payload}".encode()).hexdigest()
