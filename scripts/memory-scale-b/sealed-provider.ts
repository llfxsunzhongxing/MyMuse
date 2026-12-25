// Only this pinned set of wholly fictional stories is eligible for a paid trial.
// The runner never reads the answer file or takes a user-provided prompt.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { judgeConfigured, judgeMemory } from "../../apps/server/src/memory-judge.ts";
import { conflictMatcher } from "../../apps/server/src/suspension-policy.ts";

import { manifest } from "./sealed-manifest.ts";

const [base, part, output, requested, parallel, begin] = process.argv.slice(2);
assert(part === "dev" || part === "calibration" || part === "sealed");
const spec = manifest.partitions[part];
const content = await readFile(join(base, "inputs-" + part + ".jsonl"));
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
assert.equal(hash(content), spec.inputs);
const inputs = content
  .toString("utf8")
  .trim()
  .split(/\r?\n/)
  .map(
    (line) =>
      JSON.parse(line) as {
        id: string;
        observation: string;
        plans: string[];
        selected: number;
      },
  );
const limit = Number(requested ?? spec.cases);
const jobs = Number(parallel ?? 3);
assert(
  Number.isInteger(limit) &&
    limit > 0 &&
    limit <= spec.cases &&
    Number.isInteger(jobs) &&
    jobs > 0 &&
    jobs <= 6,
);
assert(judgeConfigured() && process.env.MYMUSE_MEMORY_MODEL === "deepseek-chat");
const revision = hash(await readFile("apps/server/src/memory-judge.ts"));
const from = Number(begin ?? 0);
assert(Number.isInteger(from) && from >= 0 && from < limit);
let offset = from;
const started = performance.now();
let prompt = 0,
  cache = 0,
  generation = 0,
  billed = 0;
const prices = { cache: 0.04, prompt: 2, generation: 8 };
const estimate = () =>
  ((prompt - cache) * prices.prompt + cache * prices.cache + generation * prices.generation) /
  1000000;
const policy = {
  requirement: hash(await readFile("apps/server/src/requirement-policy.ts")),
  presence: hash(await readFile("apps/server/src/presence-policy.ts")),
  collection: hash(await readFile("apps/server/src/collection-policy.ts")),
  disclosure: hash(await readFile("apps/server/src/disclosure-policy.ts")),
  actions: hash(await readFile("apps/server/src/actions.ts")),
};
const header = {
  part,
  policy,
  provider: hash(await readFile("scripts/memory-scale-b/sealed-provider.ts")),
  version: manifest.version,
  inputs: spec.inputs,
  revision,
  from,
  limit,
  model: process.env.MYMUSE_MEMORY_MODEL,
  prices,
  priceSource: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
  priceUnit: "peak CNY per million tokens",
  started: new Date(),
};
await writeFile(output, JSON.stringify(header) + "\n", { flag: "wx" });
const records: { index: number; elapsed: number; status: string }[] = [];
let writer = Promise.resolve();
async function run() {
  while (offset < limit) {
    const index = offset++;
    const row = inputs[index];
    const prior = row.plans.map((value, i) => ({ key: "计划" + i, value }));
    const before = performance.now();
    let usage = { prompt: 0, cache: 0, generation: 0 };
    let status = "provider-error",
      model = "",
      payloadHash = "";
    const attempts: { payloadHash: string; status: string; model: string; usage: typeof usage }[] =
      [];
    const transport: typeof fetch = async (target, init) => {
      assert.equal(target, "https://api.deepseek.com/chat/completions");
      assert(estimate() < 8, "Per-run cost ceiling");
      if (payloadHash) attempts.push({ payloadHash, status, model, usage });
      usage = { prompt: 0, cache: 0, generation: 0 };
      status = "provider-error";
      model = "";
      payloadHash = hash(String(init?.body));
      try {
        const response = await fetch(target, init);
        status = "http-" + response.status;
        if (response.ok) {
          const meta = await response.clone().json();
          model = meta.model;
          assert(
            /^(?:deepseek-(?:chat|flash|v4(?:\.1)?-flash))(?:-|$)/.test(model),
            "Unexpected model",
          );
          usage = {
            prompt: meta.usage.prompt_tokens,
            cache: meta.usage.prompt_cache_hit_tokens ?? 0,
            generation: meta.usage.completion_tokens,
          };
          assert(Object.values(usage).every((t) => Number.isSafeInteger(t) && t >= 0));
          prompt += usage.prompt;
          cache += usage.cache;
          generation += usage.generation;
          billed++;
          status = "invalid";
        }
        return response;
      } catch (error) {
        if (init?.signal?.aborted) status = "timeout";
        else if (status === "provider-error") status = "transport";
        throw error;
      }
    };
    const answer = await judgeMemory(row.observation, prior, transport);
    if (answer) status = "verified";
    const decisions = prior.map(({ key }) =>
      !answer
        ? "unavailable"
        : answer.evidence.some((e) => e.key === key)
          ? "conflict"
          : answer.uncertain.includes(key)
            ? "uncertain"
            : "compatible",
    );
    const rules = prior.map((p) =>
      conflictMatcher(row.observation)(p.value) ? "conflict" : "compatible",
    );
    const elapsed = Math.round(performance.now() - before);
    records.push({ index, elapsed, status });
    const selected = decisions[row.selected];
    const proposed =
      selected === "compatible" ? "prepare" : selected === "conflict" ? "pause" : "clarify";
    // A proposal is not an authorization. The replay has no external connectors.
    attempts.push({ payloadHash, status, model, usage });
    const result = {
      id: row.id,
      decisions,
      rules,
      proposed,
      elapsed,
      model,
      status,
      usage,
      payloadHash,
      attempts,
    };
    writer = writer.then(() => appendFile(output, JSON.stringify(result) + "\n"));
    await writer;
    if (records.length % 30 === 0)
      console.log(
        JSON.stringify({
          completed: records.length,
          billed,
          verified: records.filter((r) => r.status === "verified").length,
          estimate: estimate(),
        }),
      );
  }
}
await Promise.all(Array.from({ length: jobs }, run));
const sorted = records.map((x) => x.elapsed).sort((a, b) => a - b);
const errors = records.filter((r) => r.status !== "verified").length;
console.log(
  JSON.stringify({
    part,
    n: records.length,
    errors,
    billed,
    prompt,
    cache,
    generation,
    peakCny: estimate(),
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    seconds: (performance.now() - started) / 1000,
  }),
);
if (errors) process.exitCode = 1;
