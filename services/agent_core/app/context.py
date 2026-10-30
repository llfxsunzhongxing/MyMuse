from __future__ import annotations

import json
import re

from .models import ContextRequest, ContextResponse, MemoryDecision, MemoryRequest


def estimate_tokens(value: str) -> int:
    # A deterministic proxy used for budgeting. Actual provider usage is read
    # from DeepSeek responses during live benchmarks and never fabricated here.
    return max(1, (len(value) + 3) // 4)


def _clip(values: list[str], budget: int) -> tuple[list[str], list[str]]:
    kept: list[str] = []
    decisions: list[str] = []
    used = 0
    for value in values:
        cost = estimate_tokens(value)
        if used + cost <= budget:
            kept.append(value)
            used += cost
        else:
            decisions.append(f"trimmed {cost} estimated tokens from a background item")
    return kept, decisions


def assemble(value: ContextRequest) -> ContextResponse:
    background, trim = _clip(value.background, value.backgroundBudget)
    handoff_text = json.dumps(value.handoff.model_dump(), ensure_ascii=False)
    if estimate_tokens(handoff_text) > value.backgroundBudget:
        trim.append("handoff exceeded background budget; arrays were truncated")
        value.handoff.filesChanged = value.handoff.filesChanged[:20]
        value.handoff.unfinished = value.handoff.unfinished[:20]
        value.handoff.openConclusions = value.handoff.openConclusions[:20]

    recent: list[dict[str, str]] = []
    recent_used = 0
    for message in reversed(value.recent):
        cost = estimate_tokens(str(message))
        if recent_used + cost > value.recentBudget:
            trim.append("older recent messages moved behind history references")
            break
        recent.append(message)
        recent_used += cost
    recent.reverse()

    references: list[dict[str, str]] = []
    history_used = 0
    for reference in value.references:
        cost = estimate_tokens(str(reference))
        if history_used + cost > value.historyBudget:
            trim.append("history reference omitted by budget")
            continue
        references.append(reference)
        history_used += cost

    total = (
        estimate_tokens(value.systemPrefix)
        + sum(estimate_tokens(item) for item in background)
        + estimate_tokens(handoff_text)
        + recent_used
        + history_used
    )
    return ContextResponse(
        stablePrefix=value.systemPrefix,
        background=background,
        handoff=value.handoff,
        recent=recent,
        references=references,
        estimatedTokens=total,
        trimDecisions=trim,
    )


def compact_memory(value: MemoryRequest) -> MemoryDecision:
    handoff = value
    key_source = "|".join(
        [value.taskTitle, value.summary[:200], *value.filesChanged, *value.unfinished, *value.openConclusions]
    )
    key = re.sub(r"\s+", "-", key_source.lower())[:240]
    should_remind = bool(value.unfinished or value.openConclusions) and key not in value.priorReminderKeys
    candidates: list[dict[str, str]] = []
    if value.summary.strip():
        candidates.append(
            {
                "layer": "background",
                "status": "inferred",
                "source": f"task:{value.taskTitle}",
                "text": value.summary[:4000],
            }
        )
    for conclusion in value.openConclusions[:20]:
        candidates.append(
            {
                "layer": "history",
                "status": "inferred",
                "source": f"task:{value.taskTitle}",
                "text": conclusion[:2000],
            }
        )
    from .models import Handoff

    return MemoryDecision(
        handoff=Handoff(
            lastProcessed=value.summary[:4000] or value.taskTitle,
            filesChanged=value.filesChanged,
            unfinished=value.unfinished,
            openConclusions=value.openConclusions,
        ),
        reminder="remind" if should_remind else "silent",
        key=key,
        candidateMemories=candidates,
    )
