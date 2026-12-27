// Synthetic real HTTP/BGE/pgvector benchmark. It never connects to the daily database.
import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { createApp } from "../../apps/server/src/app.ts";
import { createStore } from "../../apps/server/src/db.ts";
import { remember } from "../../apps/server/src/personal.ts";
import { boundedMode } from "../../apps/server/src/pg-bounded.ts";
import { boundedQuery, pgSearch, startPgWorker } from "../../apps/server/src/pg-memory.ts";
import { provenance } from "./pg-provenance.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const agentCoreUrl = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(agentCoreUrl));
assert.equal(boundedMode(), "on");
assert.equal(process.env.MYMUSE_RETRIEVAL_BACKEND, "pgvector");
const size = new URL(databaseUrl).pathname.replace("/mymuse_capacity", "");
const count = (
  { "10k": 10000, "100k": 100000, "100kv4": 100000, "300k": 300000, "1m": 1000000 } as Record<
    string,
    number
  >
)[size];
const directory = process.env.MYMUSE_SCALE_ROOT ?? "D:/MyMuse-work/memory-scale-b";
const data = (
  {
    "10k": "10000-s20261219",
    "100k": "100000-s20261220",
    "100kv4": "100000-s20261225",
    "300k": "300000-s20261219",
    "1m": "1000000-s20261221",
  } as Record<string, string>
)[size];
const assisted = process.argv.includes("--assisted");
const scoped = process.argv.includes("--scoped");
const suite = (scoped ? "scoped" : "original") + (assisted ? "-assisted" : "");
const file = join(
  directory,
  "corpus",
  ...(size === "100kv4" ? ["current542"] : size === "100k" || size === "1m" ? ["scale301"] : []),
  (assisted ? "followup-" : "") + (scoped ? "scoped-" : "") + "queries-capacity-" + data + ".jsonl",
);
const contents = await readFile(file, "utf8");
type Probe = {
  owner: string;
  agentId: string;
  category: string;
  query: string;
  answerable: boolean;
  allowedVersions: { key: string }[];
  mustExcludeVersions: { key: string }[];
};
const all: Probe[] = contents
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));
const samples = Number(process.env.MYMUSE_BENCH_SAMPLES ?? 96);
assert(Number.isInteger(samples) && samples >= 8 && samples <= all.length);
const queries = all.slice(0, samples);
assert(
  queries.every((item) => item.owner === "scale-user" && item.agentId === "default"),
  "foreign scope in probe list, audit the corpus and use --scoped",
);
const rateOnly = process.argv.includes("--default-rate");
const owner = "local-user";
const scope = "default";
// Only the paired harness uses IPC. Ordinary score_capacity inputs do not
// use this mode and keep the original single-service 1/8 measurements.
const replica = process.argv.includes("--replica");
if (replica) {
  assert(process.send && scoped && !rateOnly && !assisted);
  assert.equal(process.env.MYMUSE_BENCH_WRITES, "0");
}
const log = (o: object) => {
  if (replica) process.send!({ kind: "row", ...o });
  else console.log(JSON.stringify(o));
};
async function sync(step: string) {
  if (!replica) return;
  const next = once(process, "message", { signal: AbortSignal.timeout(90_000) });
  process.send!({ kind: "wait", step });
  const [reply] = await next;
  assert.equal(reply, step);
}
const summary = (delays: number[]) => {
  const sorted = [...delays].sort((a, b) => a - b);
  const pct = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]?.toFixed(2));
  return {
    n: sorted.length,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: sorted.length >= 100 ? pct(0.99) : null,
    max: pct(1),
  };
};
const root = process.cwd();
const dataDir = await mkdtemp(join(tmpdir(), "muse-capacity-"));
process.chdir(dataDir);
const start = performance.now();
const db = await createStore({ databaseUrl });
const vectorSql = trackVectorSql(db);
// EXPLAIN only: no ANALYZE and no deletion. Never export the plan, which
// contains the actual tenant, agent and probe identifier.
type DeletePlan = {
  "Index Name"?: string;
  "Total Cost": number;
  Plans?: DeletePlan[];
};
function usesScopeKey(node: DeletePlan): boolean {
  return node["Index Name"] === "memory_chunks_fact_scope" || !!node.Plans?.some(usesScopeKey);
}
async function checkRetractionPlan(key: string) {
  const { rows } = await db.query<{ "QUERY PLAN": { Plan: DeletePlan }[] }>(
    "EXPLAIN (FORMAT JSON) DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND fact_key=$3",
    [owner, scope, key],
  );
  const plan = rows[0]["QUERY PLAN"][0].Plan;
  assert(usesScopeKey(plan), "Retraction must seek by tenant, agent and fact across generations");
  const meta = await db.query<{ bytes: string }>(
    "SELECT pg_relation_size('memory_chunks_fact_scope'::regclass)::text AS bytes",
  );
  return {
    index: "memory_chunks_fact_scope",
    bytes: Number(meta.rows[0].bytes),
    estimatedCost: plan["Total Cost"],
  };
}
const { app, agent, auth } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 0,
  publicUrl: "http://127.0.0.1",
  allowedOrigins: [],
  googleRedirectUri: "http://127.0.0.1/api/google/callback",
  agentBackend: "sample",
  dataDir,
  computerEnabled: false,
  rateLimitMax: rateOnly ? undefined : 6000,
  encryptionKey: randomBytes(32).toString("base64"),
  agentCoreUrl,
});
const { token } = await auth.session();
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
if (!server.listening) await once(server, "listening");
const port = server.address();
assert(port && typeof port !== "string");
const endpoint = "http://127.0.0.1:" + port.port + "/api/personal/suggest";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
let stop: (() => Promise<void>) | undefined;
let peak = process.memoryUsage().rss;
const watch = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage().rss);
}, 1000);
let issued = 0;
let errors = 0;
let degraded = 0;
let paused = 0;
let maxCandidates = 0;
type Answer = {
  related: string[];
  uncertain: string[];
  revision: number;
  retrieval: { bounded: boolean; degraded: boolean; actionsPaused: boolean; candidates: number };
};
async function request(text: string, agentId = scope) {
  issued++;
  const before = performance.now();
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ text, agentId }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) {
    errors++;
    throw new Error("HTTP " + response.status);
  }
  const result = (await response.json()) as Answer;
  assert.equal(result.retrieval?.bounded, true, "unexpected full scan");
  if (result.retrieval.degraded) degraded++;
  if (result.retrieval.actionsPaused) paused++;
  maxCandidates = Math.max(maxCandidates, result.retrieval.candidates);
  return { result, ms: performance.now() - before };
}
async function run(concurrency: number) {
  let cursor = 0;
  const delays: number[] = [];
  const quality: Record<
    string,
    { n: number; hits: number; first: number; empty: number; mrrSum: number; uncertain: number }
  > = {};
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < queries.length) {
        const q = queries[cursor++];
        const { result: r, ms } = await request(q.query);
        assert(
          !r.retrieval.actionsPaused && !r.retrieval.degraded,
          "unexpected paused / degraded response",
        );
        delays.push(ms);
        quality[q.category] ??= {
          n: 0,
          hits: 0,
          first: 0,
          empty: 0,
          mrrSum: 0,
          uncertain: 0,
        };
        const row = quality[q.category];
        row.n++;
        if (!r.related.length) row.empty++;
        if (r.uncertain.length) row.uncertain++;
        // No-answer/cross-scope queries may share words with authorized rows.
        // A business id from another scope must never resolve to a near match.
        assert(
          !r.related.some((k) => q.mustExcludeVersions.some((v) => v.key === k)),
          "forbidden key",
        );
        // A local fact can have the same number and subject as the bait. Report
        // non-empty negatives separately, including legitimately ambiguous IDs.
        const rank = r.related.findIndex((k) => q.allowedVersions.some((v) => v.key === k));
        if (rank >= 0) {
          row.hits++;
          row.mrrSum += 1 / (rank + 1);
        }
        if (rank === 0) row.first++;
        if (delays.length % 100 === 0)
          log({
            stage: "progress",
            concurrency,
            completed: delays.length,
            ms: summary(delays),
            peak,
          });
      }
    }),
  );
  return { concurrency, ms: summary(delays), quality };
}
try {
  log({
    stage: "open",
    suite,
    size,
    count,
    samples,
    sha256: createHash("sha256").update(contents).digest("hex"),
    at: new Date(),
    appMs: performance.now() - start,
  });
  const indexed = performance.now();
  stop = await startPgWorker(db, agentCoreUrl);
  const prepareMs = performance.now() - indexed;
  const {
    rows: [inventory],
  } = await db.query<{ facts: number; chunks: number; bytes: string; model: string }>(
    `
    SELECT (SELECT count(*)::int FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable) facts,
    count(*)::int chunks,pg_database_size(current_database()) bytes,min(model_fingerprint) model FROM memory_chunks
    WHERE owner=$1 AND agent_id=$2 AND generation=1`,
    [owner, scope],
  );
  assert.equal(inventory.facts, count, "capacity drift");
  log({
    stage: "ready",
    inventory,
    prepareMs,
    peak,
    build: await provenance(db, owner, scope, inventory.model),
  });
  if (rateOnly) {
    const launch = Date.now();
    const statuses: Record<string, number> = {};
    async function probe() {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: queries[0].query }),
        signal: AbortSignal.timeout(12000),
      });
      await response.arrayBuffer();
      return response.status;
    }
    for (let i = 0; i < 128; i++) {
      const status = await probe();
      statuses[status] = (statuses[status] ?? 0) + 1;
    }
    const windowMs = Date.now() - launch;
    assert(
      windowMs < 60000 && statuses["200"] === 120 && statuses["429"] === 8,
      "rate-limit accounting",
    );
    await pause(Math.max(1, 61000 - windowMs));
    const after = await probe();
    log({
      stage: "defaultRate",
      size,
      statuses,
      windowMs,
      after,
      seconds: (Date.now() - launch) / 1000,
    });
    assert.equal(after, 200);
  } else {
    await sync("cold");
    const beganMs = Date.now();
    const cold = await request(queries[0].query);
    if (replica) log({ stage: "boot", beganMs, completedMs: Date.now() });
    assert(!cold.result.retrieval.degraded, "BGE unavailable");
    const toy = "[1," + "0,".repeat(510) + "0]";
    const plan = await db.query<{ "QUERY PLAN": string }>("EXPLAIN " + boundedQuery(false), [
      toy,
      owner,
      scope,
      inventory.model,
    ]);
    const indexes = plan.rows
      .map((r) => r["QUERY PLAN"].match(/Index Scan using (\S+)/)?.[1])
      .filter(Boolean);
    assert(
      indexes.some((i) => i?.startsWith("memory_bounded_")),
      "ANN index not used",
    );
    log({ stage: "cold", coldMs: cold.ms, indexes, candidates: cold.result.retrieval.candidates });
    for (const q of queries.slice(0, 8)) await request(q.query);
    for (const concurrency of replica ? [1, 4] : [1, 8]) {
      await sync("hot-" + concurrency);
      log({ stage: "http", ...(await run(concurrency)) });
    }
    const writes = Number(process.env.MYMUSE_BENCH_WRITES ?? 12);
    assert(Number.isInteger(writes) && writes >= 0 && writes <= 100);
    const probe = "校验" + randomBytes(7).toString("hex");
    const visible: number[] = [];
    const accepted: number[] = [];
    const retraction =
      size === "1m" && !replica && writes === 24 ? await checkRetractionPlan(probe) : null;
    let revision = cold.result.revision;
    for (let i = 0; i <= writes && writes; i++) {
      const value = "暂存专用编号" + probe + "变更" + i + "号本次核验";
      const at = performance.now();
      const remove = i === writes;
      await remember(db, owner, {
        key: probe,
        expected: revision,
        value,
        status: remove ? "retracted" : "active",
      });
      accepted.push(performance.now() - at);
      revision++;
      const committed = performance.now();
      for (;;) {
        const { result } = await request(value);
        assert.equal(result.revision, revision);
        if (remove) assert(!result.related.includes(probe), "withdrawn key returned");
        if (!result.retrieval.actionsPaused && (remove || result.related[0] === probe)) {
          visible.push(performance.now() - committed);
          break;
        }
        assert(performance.now() - committed < 15000, "visibility timeout");
        await pause(40);
      }
      if (!remove) assert(!(await request(value, "sibling")).result.related.includes(probe));
    }
    const other = await pgSearch(db, agentCoreUrl, "missing-other", scope, queries[0].query);
    assert.equal(other.scores.size, 0);
    const {
      rows: [reconciled],
    } = await db.query<{ outstanding: number; stale: number }>(
      `
    SELECT (SELECT count(*)::int FROM memory_outbox WHERE processed_at IS NULL AND next_attempt_at<=now()) outstanding,
      (SELECT count(*)::int FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND fact_key=$3) stale`,
      [owner, scope, probe],
    );
    assert.equal(reconciled.outstanding + reconciled.stale, 0);
    log({
      stage: "end",
      size,
      issued,
      vectorSql: vectorSql(),
      errors,
      degraded,
      paused,
      maxCandidates,
      peak,
      ...(replica ? { processPeakKiB: process.resourceUsage().maxRSS } : {}),
      visible: summary(visible),
      // Keep all 25 observations in the gate. Separate the last retraction
      // so it cannot disappear behind an otherwise fast P95.
      ...(retraction
        ? {
            retraction: {
              ...retraction,
              updatesMs: visible.slice(0, -1).map((ms) => Number(ms.toFixed(2))),
              retractMs: Number(visible.at(-1)!.toFixed(2)),
            },
          }
        : {}),
      accepted: summary(accepted),
      crossScope: 0,
      ...reconciled,
      seconds: (performance.now() - start) / 1000,
    });
    assert.equal(errors + degraded, 0);
  }
} finally {
  clearInterval(watch);
  if (stop) await stop();
  server.close();
  await agent.stop();
  await db.close();
  process.chdir(root);
  await rm(dataDir, { recursive: true, force: true });
}
