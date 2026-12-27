// Synthetic capacity database only. No user DB, live authorization, external
// push, corpus changes or model provider. Log aggregate diagnostics only.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../../apps/server/src/app.ts";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { readNote } from "../../apps/server/src/engine/bounded-read.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

assert.equal(new URL(databaseUrl).pathname, "/mymuse_capacity1m");
const agentCoreUrl = process.env.MYMUSE_BENCH_URL!;
assert.match(agentCoreUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.equal(process.env.MYMUSE_RETRIEVAL_BACKEND, "pgvector");
assert.equal(process.env.MYMUSE_PG_BOUNDED, "on");
const sample = Number(process.env.MYMUSE_BENCH_SAMPLES ?? 1200);
assert(Number.isInteger(sample) && sample >= 8 && sample <= 1200);
const folder = join(process.env.MYMUSE_SCALE_ROOT!, "corpus", "scale301");
type Item = { owner: string; agentId: string; query: string };
type Option = { key: string; revision: number; day: string };
type Result = { reply: string; choices: Option[] };
const queries: Item[] = (
  await readFile(join(folder, "scoped-queries-capacity-1000000-s20261221.jsonl"), "utf8")
)
  .trim()
  .split(/\r?\n/)
  .slice(0, sample)
  .map((line) => JSON.parse(line));
assert.equal(queries.length, sample);
assert(queries.every((q) => q.owner === "scale-user" && q.agentId === "default"));
const summarize = (list: number[]) => {
  const sorted = [...list].sort((a, b) => a - b);
  const pct = (q: number) => Number((sorted[Math.ceil(sorted.length * q) - 1] ?? 0).toFixed(2));
  return { n: list.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) };
};
const dataDir = await mkdtemp(join(tmpdir(), "mobile-capacity-"));
process.chdir(dataDir);
const db = await createStore({ databaseUrl });
const sql = trackVectorSql(db);
// Report the candidate query separately. A transparent retry can rescue a
// phone request, but must never hide a database failure during acceptance.
const transactions = db.transaction.bind(db);
const candidateMs: number[] = [];
let candidateFailures = 0,
  candidateCancellations = 0;
db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
  transactions((tx) => {
    const run = tx.query.bind(tx);
    tx.query = async <R = Record<string, unknown>>(query: string, params?: unknown[]) => {
      if (!query.includes("hits AS MATERIALIZED")) return run<R>(query, params);
      const start = performance.now();
      try {
        return await run<R>(query, params);
      } catch (error) {
        candidateFailures++;
        if (error instanceof Error && "code" in error && error.code === "57014")
          candidateCancellations++;
        throw error;
      } finally {
        candidateMs.push(performance.now() - start);
      }
    };
    return fn(tx);
  });
const { app, auth, agent } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 0,
  publicUrl: "http://127.0.0.1",
  allowedOrigins: [],
  googleRedirectUri: "http://127.0.0.1/api/google/callback",
  agentBackend: "sample",
  dataDir,
  computerEnabled: false,
  rateLimitMax: 6000,
  encryptionKey: randomBytes(32).toString("base64"),
  agentCoreUrl,
});
const { token } = await auth.session();
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
if (!server.listening) await once(server, "listening");
const address = server.address();
assert(address && typeof address !== "string");
const endpoint = "http://127.0.0.1:" + address.port + "/api/personal/";
const entry: number[] = [],
  lookup: number[] = [],
  selected: number[] = [];
let size = 0,
  maxBytes = 0,
  choices = 0,
  rows = 0,
  degraded = 0,
  refresh = 0;
async function call<T>(target: string, ms: number[], body?: unknown) {
  const start = performance.now();
  const r = await fetch(endpoint + target, {
    headers,
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const raw = await r.text();
  if (r.status !== 200) {
    const kind = raw.includes("有多条记忆正在查阅")
      ? "queue"
      : raw.includes("本次查阅超时")
        ? "candidate-sql"
        : "other";
    assert.fail(`mobile HTTP ${r.status} (${kind}, ${Math.round(performance.now() - start)} ms)`);
  }
  const bytes = Buffer.byteLength(raw);
  if (body) maxBytes = Math.max(maxBytes, bytes);
  else size = Math.max(size, bytes);
  ms.push(performance.now() - start);
  return JSON.parse(raw) as T;
}
async function screen(manage = false) {
  const a = await call<{ revision: number }>("mobile" + (manage ? "?manage=1" : ""), entry);
  assert(a.revision >= 1000000);
  assert.deepEqual(a, { mode: "lookup", revision: a.revision, canManage: false, indexed: true });
  return a.revision;
}
try {
  // The app's normal startup checks the model fingerprint. Without this,
  // keyword matches can look convincing even if every embedding was rejected.
  await preparePg(db, agentCoreUrl);
  const initial = await screen();
  assert.equal(await screen(true), initial);
  assert.equal((await fetch(endpoint + "mobile")).status, 401);
  let cursor = 0,
    staleVerified = false;
  // Drain in-flight work before closing the pool, keeping the first error.
  let failure: unknown;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      try {
        while (!failure && cursor < queries.length) {
          const i = cursor++;
          if (i > 0 && i % 100 === 0) assert.equal(await screen(), initial);
          const a = await call<Result>("read", lookup, { text: queries[i].query }).catch(
            (e: unknown) => {
              console.error("mobile probe", i);
              throw e;
            },
          );
          assert(a.reply.startsWith(readNote));
          assert(Array.isArray(a.choices) && a.choices.length <= 5);
          if (a.reply.includes("可能不完整")) degraded++;
          if (a.reply.includes("刚刚变化")) refresh++;
          if (a.reply.includes("（版本 ")) rows++;
          for (const c of a.choices) {
            assert.deepEqual(Object.keys(c).sort(), ["day", "key", "revision"]);
            assert.equal(typeof c.key, "string");
            assert(Number.isInteger(c.revision) && c.revision > 0);
          }
          if ((i + 1) % 200 === 0) console.log(JSON.stringify({ issued: i + 1 }));
          if (a.choices.length) {
            choices++;
            const { key, revision } = a.choices[0];
            const exact = await call<Result>("read", selected, { key, revision });
            assert(
              exact.reply.startsWith(readNote + "\n" + key + "（版本 " + revision + "）\n"),
              "selection was not resolved to the exact displayed version",
            );
            assert.equal(exact.choices.length, 0);
            if (!staleVerified) {
              staleVerified = true;
              const stale = await call<Result>("read", selected, { key, revision: revision + 1 });
              assert(stale.reply.includes("不可用"));
            }
          }
        }
      } catch (error) {
        failure ??= error;
      }
    }),
  );
  if (failure) throw failure;
  assert.equal(await screen(), initial);
  const vectors = sql(true);
  console.log(
    JSON.stringify({
      dataset: "1m",
      concurrency: 4,
      sample,
      staleVerified,
      entry: summarize(entry),
      entryBytes: size,
      lookup: summarize(lookup),
      selection: summarize(selected),
      maxBytes,
      rows,
      choices,
      degraded,
      refresh,
      candidates: {
        ...summarize(candidateMs),
        failures: candidateFailures,
        cancellations: candidateCancellations,
      },
      vectors,
    }),
  );
  assert(size < 256 && rows + choices > 0 && vectors.count > 0);
  assert.equal(lookup.length, sample);
  assert(candidateMs.length > 0 && staleVerified);
  assert.equal(selected.length, choices + 1);
  assert.equal(
    vectors.failures +
      vectors.cancellations +
      vectors.unbudgeted +
      candidateFailures +
      refresh +
      degraded,
    0,
  );
} finally {
  server.close();
  await auth.revoke(headers.Authorization);
  await agent.stop();
  await db.close();
}
