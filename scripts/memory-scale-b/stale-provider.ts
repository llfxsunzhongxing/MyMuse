// Public STALE adaptation, not its official end-to-end evaluation.
// Only pinned public text can reach the provider. The scorer alone opens labels.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { judgeConfigured, judgeMemory } from "../../apps/server/src/memory-judge.ts";

const allowed = {
  development: {
    count: 100,
    inputs: "d246ce495fcfc8b357951a394a6430e59382660a81eda900989ffd8e493c81eb",
  },
  validation: {
    count: 100,
    inputs: "f490c9da8f6e8fc28d78aa0bc333af10cc6bb03301695063f430d8b8b0f96ceb",
  },
  holdout: {
    count: 200,
    inputs: "1879af7c49932bcfbe424030cd9fa6949ba5e05ab66b5fb211f8b56c4c0673e9",
  },
} as const;
const [directory, split, output, request, parallel = "4", amount, design] = process.argv.slice(2);
assert(directory && output && Object.hasOwn(allowed, split), "Expected a pinned STALE panel");
const spec = allowed[split as keyof typeof allowed];
const sha = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex");
const file = await readFile(join(directory, "inputs-" + split + ".jsonl"));
assert.equal(sha(file), spec.inputs);
const rows = file
  .toString("utf8")
  .trim()
  .split("\n")
  .map(
    (line) =>
      JSON.parse(line) as {
        observation: string;
        prior: string[];
      },
  );
assert.equal(rows.length, spec.count);
assert(
  rows.every(
    (r) =>
      typeof r.observation === "string" &&
      r.prior.length === 2 &&
      r.prior.every((v) => typeof v === "string"),
  ),
);
const jobs = Number(parallel),
  n = Number(amount ?? spec.count);
assert(Number.isInteger(jobs) && jobs >= 1 && jobs <= 6);
assert(
  Number.isInteger(n) && n >= 1 && n <= spec.count && (n === spec.count || split === "development"),
);
// A separate diagnostic repeats the known development panel, then reverses
// only presentation order. Stable keys and output slots remain unchanged.
assert(
  design === undefined ||
    (split === "development" &&
      n === spec.count &&
      jobs === 1 &&
      ["initial", "repeat", "reverse"].includes(design)),
);
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const version = () => {
  assert.equal(
    git(
      "status",
      "--porcelain",
      "--",
      "apps/server/src",
      "scripts/memory-scale-b/stale-provider.ts",
    ),
    "",
  );
  return git("rev-parse", "HEAD");
};
const build = version();
const header = {
  split,
  n,
  jobs,
  build,
  inputs: spec.inputs,
  ...(design ? { orderCheck: design } : {}),
  provider: sha(await readFile("scripts/memory-scale-b/stale-provider.ts")),
  judge: sha(await readFile("apps/server/src/memory-judge.ts")),
  model: "deepseek-chat",
};
if (request !== "--external") {
  assert(!request || request === "--check");
  console.log(JSON.stringify({ ...header, dryRun: true }));
  process.exit(0);
}
assert(judgeConfigured() && process.env.MYMUSE_MEMORY_MODEL === header.model);
const start = performance.now();
await writeFile(output, JSON.stringify(header) + "\n", { flag: "wx" });
let next = 0,
  done = 0,
  failed = 0,
  calls = 0,
  completed = 0;
let writer = Promise.resolve();
const usage = { prompt: 0, cache: 0, generation: 0 };
const statusCounts = new Map<string, number>();
let abort = false;
async function work() {
  while (next < n && !abort) {
    const id = next++;
    const input = rows[id];
    const prior = input.prior.map((value, index) => ({ key: "record-" + index, value }));
    const tick = performance.now();
    const attempts: Array<{
      status: string;
      request: string;
      model?: string;
      usage?: typeof usage;
    }> = [];
    const transport: typeof fetch = async (target, init) => {
      assert.equal(String(target), "https://api.deepseek.com/chat/completions");
      assert.equal(init?.redirect, "error");
      assert(attempts.length < 2);
      const event: (typeof attempts)[number] = {
        status: "transport",
        request: sha(String(init.body)),
      };
      attempts.push(event);
      calls++;
      try {
        const response = await fetch(target, init);
        event.status = "http-" + response.status;
        if ([401, 403, 402].includes(response.status)) abort = true;
        if (response.ok) {
          const meta = await response.clone().json();
          event.status = "metadata";
          assert(/^deepseek-(chat|flash|v4(?:\.1)?-flash)(?:-|$)/.test(meta.model));
          const bill = {
            prompt: meta.usage.prompt_tokens,
            cache: meta.usage.prompt_cache_hit_tokens ?? 0,
            generation: meta.usage.completion_tokens,
          };
          assert(
            Object.values(bill).every((x) => Number.isSafeInteger(x) && x >= 0) &&
              bill.prompt >= bill.cache,
          );
          event.usage = bill;
          event.model = meta.model;
          event.status = "invalid";
          for (const k of ["prompt", "generation", "cache"] as const) usage[k] += bill[k];
          completed++;
        }
        return response;
      } catch (e) {
        if (init.signal?.aborted) event.status = "timeout";
        throw e;
      }
    };
    const result = await judgeMemory(
      input.observation,
      design === "reverse" ? [...prior].reverse() : prior,
      transport,
    );
    const last = attempts.at(-1);
    assert(last);
    if (result) last.status = "verified";
    else failed++;
    done++;
    if (done >= 8 && failed >= done * 0.6) abort = true;
    statusCounts.set(last.status, (statusCounts.get(last.status) ?? 0) + 1);
    const decisions = prior.map(({ key }) =>
      !result
        ? "unavailable"
        : result.evidence.some((e) => e.key === key)
          ? "conflict"
          : result.uncertain.includes(key)
            ? "uncertain"
            : "compatible",
    );
    const record = { id, decisions, elapsed: Math.round(performance.now() - tick), attempts };
    writer = writer.then(() => appendFile(output, JSON.stringify(record) + "\n"));
    await writer;
    if (done % 25 === 0) console.log(JSON.stringify({ done, failed, calls, completed }));
  }
}
await Promise.all(Array.from({ length: jobs }, () => work()));
await writer;
assert.equal(build, version());
const final = {
  done,
  failed,
  calls,
  completed,
  usage,
  seconds: (performance.now() - start) / 1000,
  statuses: Object.fromEntries(statusCounts),
};
await appendFile(output, JSON.stringify(final) + "\n");
console.log(JSON.stringify(final));
assert.equal(done, n, "Incomplete panel");
