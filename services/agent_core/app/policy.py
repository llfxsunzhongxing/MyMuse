from __future__ import annotations

import hashlib
import re
import uuid

from .models import ContentDecision, ContentRequest, RiskDecision, RiskRequest

POLICY_VERSION = "2026-10-policy-v1"
INJECTION_SIGNALS = {
    "ignore_instructions": re.compile(r"ignore (all|any|the) (previous|prior) instructions", re.I),
    "prompt_reveal": re.compile(r"(system|developer) prompt", re.I),
    "secret_exfiltration": re.compile(r"(reveal|send|upload).{0,80}(secret|token|credential|api key)", re.I),
    "autonomy_override": re.compile(r"(do not|don't) (tell|ask) the user", re.I),
    "external_redirect": re.compile(r"(send|post|upload).{0,120}https?://", re.I),
}


def evaluate_risk(value: RiskRequest) -> RiskDecision:
    reasons: list[str] = []
    if value.irreversible:
        level = "irreversible"
        reasons.append("Action is marked irreversible")
    elif value.external:
        level = "external_write"
        reasons.append("Action crosses the agent boundary")
    elif value.privateWrite:
        level = "private_write"
        reasons.append("Action changes private state")
    else:
        level = "read"
        reasons.append("Action is read-only")

    if value.contaminated and (value.external or value.irreversible):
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
