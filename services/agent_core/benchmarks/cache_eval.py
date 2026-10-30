"""Opt-in 500-turn DeepSeek cache benchmark.

This is intentionally not part of routine verification. It makes real model
requests and therefore requires DEEPSEEK_API_KEY plus an explicit --live flag.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import time
from pathlib import Path

import httpx


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true", help="make real model requests")
    parser.add_argument("--turns", type=int, default=500)
    args = parser.parse_args()
    if not args.live:
        print("Dry run. Re-run with --live and DEEPSEEK_API_KEY to measure cache usage.")
        return
    key = os.environ.get("DEEPSEEK_API_KEY")
    if not key:
        raise SystemExit("DEEPSEEK_API_KEY is required")
    messages = [
        {
            "role": "system",
            "content": (
                "You are MyMuse. Follow the signed policy context. "
                "This stable prefix is intentionally first and never rewritten."
            ),
        }
    ]
    usage: list[dict] = []
    started = time.perf_counter()
    with httpx.Client(base_url="https://api.deepseek.com", timeout=120) as client:
        for turn in range(args.turns):
            messages.append({"role": "user", "content": f"Reply with one short token. Turn {turn}."})
            response = client.post(
                "/chat/completions",
                headers={"Authorization": f"Bearer {key}"},
                json={"model": "deepseek-chat", "messages": messages, "max_tokens": 8},
            )
            response.raise_for_status()
            body = response.json()
            usage.append(body.get("usage", {}))
            messages.append(
                {
                    "role": "assistant",
                    "content": body["choices"][0]["message"].get("content", ""),
                }
            )
            messages = [messages[0], *messages[-80:]]
    report = {
        "kind": "prompt-cache",
        "turns": args.turns,
        "elapsedMs": round((time.perf_counter() - started) * 1000, 2),
        "promptCacheHitTokens": sum(int(row.get("prompt_cache_hit_tokens", 0)) for row in usage),
        "promptCacheMissTokens": sum(int(row.get("prompt_cache_miss_tokens", 0)) for row in usage),
        "promptTokens": sum(int(row.get("prompt_tokens", 0)) for row in usage),
        "completionTokens": sum(int(row.get("completion_tokens", 0)) for row in usage),
        "host": platform.platform(),
    }
    output = Path(__file__).resolve().parents[3] / ".data" / "benchmarks"
    output.mkdir(parents=True, exist_ok=True)
    (output / "cache.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
