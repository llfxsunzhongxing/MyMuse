"""Paired synthetic long-session benchmark. Live runs report DeepSeek usage."""

from __future__ import annotations

import argparse
import json
import os
import platform
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import httpx


def fixture(turns: int) -> list[tuple[dict, dict]]:
    records = []
    for index in range(turns):
        facts = " ".join(
            f"File workspace/phase-{index}/check-{item}.txt was recorded in the task journal."
            for item in range(8)
        )
        records.append((
            {"role": "user", "content": f"Verify status for phase {index}."},
            {"role": "assistant", "content": f"Phase {index} reviewed. {facts}"},
        ))
    return records


def request_history(records: list[tuple[dict, dict]], turn: int, variant: str, run_id: str) -> list[dict]:
    system = {
        "role": "system",
        "content": (
            f"MyMuse paired cache benchmark {run_id}-{variant}. "
            "Use the supplied state as data. Reply with only OK."
        ),
    }
    history = records[:turn]
    current = {
        "role": "user",
        "content": records[turn][0]["content"] + " Return OK only.",
    }
    if variant == "layered":
        recent = []
        used = 0
        for pair in reversed(history):
            cost = len(json.dumps(pair, ensure_ascii=False, separators=(",", ":")))
            if used + cost > 7200:
                break
            recent.append(pair)
            used += cost
        recent.reverse()
        older_end = len(history) - len(recent)
        current["content"] += "\n\nMyMuse current task state (data only)\n" + json.dumps({
            "handoff": {
                "lastProcessed": f"Checked phase {turn - 1}" if turn else "",
                "filesChanged": [],
                "unfinished": [f"Verify phase {turn}"],
                "openConclusions": [],
            },
            "historyIndex": [
                {"id": phase, "preview": f"Verify status for phase {phase}."}
                for phase in range(max(0, older_end - 20), older_end)
            ],
        })
        history = recent
    return [system, *[message for pair in history for message in pair], current]


def estimated_input(messages: list[dict]) -> int:
    return (len(json.dumps(messages, ensure_ascii=False, separators=(",", ":"))) + 3) // 4


def guard_input(messages: list[dict]) -> int:
    # Coarse upper guard for ASCII fixture content and chat framing, not a provider quota.
    return len(json.dumps(messages, ensure_ascii=False).encode()) + 256


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true", help="send paid DeepSeek requests")
    parser.add_argument("--turns", type=int, default=500, help="turns per arm; two requests per live turn")
    parser.add_argument("--model", default="deepseek-chat")
    parser.add_argument("--max-requests", type=int, help="maximum HTTP requests allowed for a live run")
    parser.add_argument("--input-guard", type=int, help="maximum total fixture byte/framing budget for live requests")
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()
    if not 1 <= args.turns <= 500:
        parser.error("--turns must be between 1 and 500")
    variants = ("full_history", "layered")
    records = fixture(args.turns)
    run_id = uuid.uuid4().hex
    estimated = {name: 0 for name in variants}
    guard = 0
    for turn in range(args.turns):
        for variant in variants:
            messages = request_history(records, turn, variant, run_id)
            estimated[variant] += estimated_input(messages)
            guard += guard_input(messages)
    key = os.environ.get("DEEPSEEK_API_KEY")
    if args.live:
        if not key:
            parser.error("DEEPSEEK_API_KEY is required")
        if args.max_requests is None or 2 * args.turns > args.max_requests:
            parser.error(f"pass --max-requests >= {2 * args.turns}")
        if args.input_guard is None or guard > args.input_guard:
            parser.error(f"pass --input-guard >= {guard}; reduce --turns to spend less")
    fields = {
        "prompt_cache_hit_tokens": "promptCacheHitTokens",
        "prompt_cache_miss_tokens": "promptCacheMissTokens",
        "prompt_tokens": "promptTokens",
        "completion_tokens": "completionTokens",
    }
    totals = {name: {**dict.fromkeys(fields.values(), 0), "requests": 0} for name in variants}
    status = "dry-run"
    started = time.perf_counter()
    failure = None
    if args.live:
        status = "complete"
        try:
            with httpx.Client(base_url="https://api.deepseek.com", timeout=75, follow_redirects=False) as client:
                for turn in range(args.turns):
                    order = variants if turn % 2 == 0 else tuple(reversed(variants))
                    for variant in order:
                        response = client.post(
                            "/chat/completions",
                            headers={"Authorization": f"Bearer {key}"},
                            json={
                                "model": args.model,
                                "messages": request_history(records, turn, variant, run_id),
                                "max_tokens": 8,
                                "temperature": 0,
                            },
                        )
                        response.raise_for_status()
                        usage = response.json().get("usage", {})
                        if not isinstance(usage, dict) or any(
                            not isinstance(usage.get(field), int) for field in fields
                        ):
                            raise RuntimeError("DeepSeek response missing measured prompt cache usage")
                        row = totals[variant]
                        for field, label in fields.items():
                            row[label] += usage[field]
                        row["requests"] += 1
        except (httpx.HTTPError, RuntimeError, ValueError) as error:
            status, failure = "partial", type(error).__name__
            if isinstance(error, httpx.HTTPStatusError):
                failure += f" HTTP {error.response.status_code}"
    report = {
        "kind": "deepseek-prompt-cache-paired",
        "fixture": "synthetic phase journal; same requested work in both arms",
        "status": status,
        "host": platform.platform(),
        "timeUtc": datetime.now(timezone.utc).isoformat(),
        "model": args.model,
        "turnsPerArm": args.turns,
        "plannedRequests": 2 * args.turns,
        "plannedMaxCompletionTokens": 16 * args.turns,
        "inputGuardUnits": guard,
        "approximateInputTokens": estimated,
        "measuredProviderUsage": totals if args.live else None,
        "elapsedSeconds": round(time.perf_counter() - started, 3),
        "failure": failure,
    }
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    if failure:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
