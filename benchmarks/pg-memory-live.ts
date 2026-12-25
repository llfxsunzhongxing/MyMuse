// Synthetic, isolated PostgreSQL and loopback BGE only. Never use the daily database.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { serve } from "@hono/node-server";
import { Timings } from "./memory-scale-b/timings.ts";

const databaseUrl = process.env.MYMUSE_TEST_PG ?? "";
const embedded = process.argv.includes("--embedded");
if (embedded) process.env.MYMUSE_TEST_EMBEDDED_VECTOR = "true";
const pg = new URL(databaseUrl || "http://localhost");
const agentCoreUrl = process.env.MYMUSE_BENCH_URL;
if (!embedded)
  assert(
    pg.hostname === "127.0.0.1" &&
      /^\/mymuse_vector(?:301|[4-9][0-9]{2,3})$/.test(pg.pathname) &&
      pg.protocol === "postgresql:" &&
      pg.username === "mymuse_scale_b" &&
      ["55489", "25489"].includes(pg.port) &&
      !pg.search &&
      !pg.hash,
  );
assert(agentCoreUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(agentCoreUrl));
const interval = Number(process.env.MYMUSE_BENCH_INTERVAL_MS ?? 2300);
const bursts = process.argv.includes("--bursts");
assert(Number.isInteger(interval) && interval >= 0 && interval < 60000);
const root = process.cwd();
const dataDir = await mkdtemp(join(tmpdir(), "muse-vector-"));
process.chdir(dataDir);
process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
const { createStore } = await import("../apps/server/src/db.ts");
const { createApp } = await import("../apps/server/src/app.ts");
const { remember } = await import("../apps/server/src/personal.ts");
const db = await createStore(embedded ? {} : { databaseUrl });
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
  rateLimitMax: process.argv.includes("--isolated-throughput") ? 6000 : undefined,
  encryptionKey: randomBytes(32).toString("base64"),
  agentCoreUrl,
});
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
const owner = "local-user";
const { token } = await auth.session();

import { setTimeout as pause } from "node:timers/promises";

const { startPgWorker, pgSearch, preparePg } = await import("../apps/server/src/pg-memory.ts");
const { snapshot } = await import("../apps/server/src/personal.ts");
if (!server.listening) await once(server, "listening");
const address = server.address();
assert(address && typeof address !== "string");
const endpoint = "http://127.0.0.1:" + address.port + "/api/personal/suggest";
const key = "档案" + randomBytes(6).toString("hex");
const query = "给宠物做绝育去哪儿";
let revision = (await snapshot(db, owner)).revision;
const legacyOwner = "legacy-" + key;
await db.query(
  `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT $1,'default',i,'档案',tstzrange(starts,NULL,'[)'),now()+i*interval '1 millisecond',
 jsonb_build_object('key','档案','value','宠物绝育医院','status','active','revision',i,
 'layer','fact','source','synthetic','from',starts,'known',now()+i*interval '1 millisecond','depends','[]'::jsonb)
 FROM (VALUES (1,now()-interval '1 day'),(2,now()+interval '1 day')) x(i,starts)`,
  [legacyOwner],
);
const stop = await startPgWorker(db, agentCoreUrl);
let readsStarted = 0;
let paused = 0;
let degraded = 0;
const latencies = new Timings(),
  visible = new Timings();
const httpWindow = new Timings(),
  visibleWindow = new Timings();
const first = new Timings(),
  last = new Timings();
let firstUntil = -Infinity,
  lastFrom = Infinity;
const counters = { ok: 0, timeout: 0, serverError: 0, rateLimited: 0 };
async function ask(measured = false) {
  readsStarted++;
  const start = performance.now();
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ text: query }),
      signal: AbortSignal.timeout(12000),
    });
    // Only ordinary reads can tolerate an observed availability error. Never
    // suppress a failed safety assertion, sentinel, write or verification.
    if (res.status === 429 || res.status >= 500) {
      counters[res.status === 429 ? "rateLimited" : "serverError"]++;
      await res.arrayBuffer();
      if (measured) return null;
    }
    assert.equal(res.status, 200);
    const response = await res.json();
    assert(response && Number.isSafeInteger(response.revision) && Array.isArray(response.related));
    if (response.retrieval?.degraded) degraded++;
    if (response.retrieval?.actionsPaused) paused++;
    counters.ok++;
    return response;
  } catch (error) {
    if ((error as Error).name !== "TimeoutError") throw error;
    counters.timeout++;
    if (!measured) throw error;
    return null;
  } finally {
    const now = performance.now();
    const elapsed = now - start;
    latencies.push(elapsed);
    httpWindow.push(elapsed);
    if (now < firstUntil) first.push(elapsed);
    if (now >= lastFrom) last.push(elapsed);
  }
}
let observedRevision: number | undefined;
async function change(value: string, status = "active") {
  await remember(db, owner, { key, expected: revision, value, status });
  revision++;
  const start = performance.now();
  while (performance.now() - start < 30000) {
    const result = await pgSearch(db, agentCoreUrl!, owner, "default", query);
    if (observedRevision === undefined || !result.scores.has(observedRevision)) {
      if (
        status === "retracted"
          ? !result.pending && !result.scores.has(revision)
          : result.scores.has(revision) && !result.incomplete
      ) {
        observedRevision = revision;
        const elapsed = performance.now() - start;
        visible.push(elapsed);
        visibleWindow.push(elapsed);
        return;
      }
    }
    await pause(75);
  }
  throw Error("Vector not visible before deadline");
}
try {
  const legacyDeadline = performance.now() + 15000;
  while (true) {
    const legacy = await pgSearch(db, agentCoreUrl, legacyOwner, "default", query);
    assert(!legacy.scores.has(2));
    if (legacy.scores.has(1) && !legacy.incomplete) break;
    assert(performance.now() < legacyDeadline, "Event-only store failed migration");
    await pause(75);
  }
  await change("橘猫手术已经预约星河动物医院");
  const initial = await ask();
  assert(initial.vectorRecall && initial.retrieval?.results > 0 && initial.related.includes(key));
  const outside = await pgSearch(db, agentCoreUrl, "other", "default", query);
  assert.equal(outside.scores.size, 0);
  const sibling = await pgSearch(db, agentCoreUrl, owner, "sibling", query);
  assert.equal(sibling.scores.size, 0);
  process.env.MYMUSE_RETRIEVAL_BACKEND = "exact";
  assert((await pgSearch(db, agentCoreUrl, owner, "default", query)).scores.has(revision));
  process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
  await change("既往医嘱及注意事项。".repeat(40) + "橘猫手术已经预约星河动物医院");
  const before = await db.query<{ content_hash: string; vec: string }>(
    "SELECT content_hash,embedding::text AS vec FROM memory_chunks WHERE owner=$1 AND agent_id='default' AND fact_key=$2 AND chunk_no=0",
    [owner, key],
  );
  await change("既往医嘱及注意事项。".repeat(40) + "橘猫手术改到月光动物医院");
  const after = await db.query<{ content_hash: string; vec: string }>(
    "SELECT content_hash,embedding::text AS vec FROM memory_chunks WHERE owner=$1 AND agent_id='default' AND fact_key=$2 AND chunk_no=0",
    [owner, key],
  );
  assert(before.rows[0]?.vec);
  assert.deepEqual(after.rows, before.rows);
  const { ActionService } = await import("../apps/server/src/actions.ts");
  let simulatedWrites = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async (_owner, _input, _connection, _version, guard) => {
      await guard?.();
      simulatedWrites++;
      return "synthetic receipt";
    },
  });
  const taskId = "verify-" + key;
  await db.put(owner, "tasks", { id: taskId, agentId: "default", status: "running" });
  const draft = {
    kind: "email.send",
    data: { to: ["synthetic@example.invalid"], subject: "模拟", body: "模拟" },
  };
  // Delete the middle chunk of this synthetic record only. A surviving prefix
  // must not pass readiness, and a repeated startup must repair the record.
  for (let repeat = 0; repeat < 2; repeat++) {
    const stale = await actions.propose(owner, draft, undefined, taskId);
    const removed = await db.query(
      "DELETE FROM memory_chunks WHERE owner=$1 AND agent_id='default' AND fact_key=$2 AND revision=$3 AND chunk_no=1 RETURNING chunk_no",
      [owner, key, revision],
    );
    assert.equal(removed.rows.length, 1);
    const damaged = await pgSearch(db, agentCoreUrl, owner, "default", query);
    assert(damaged.incomplete && !damaged.pending);
    const denied = await actions.decide(owner, stale.id, stale.hash, "approve");
    assert.equal(denied.status, "failed");
    assert.match(denied.error ?? "", /索引/);
    assert.equal(simulatedWrites, 0);
    await preparePg(db, agentCoreUrl);
    const deadline = performance.now() + 15000;
    while (true) {
      const repaired = await pgSearch(db, agentCoreUrl, owner, "default", query);
      if (!repaired.incomplete && repaired.scores.has(revision)) break;
      assert(performance.now() < deadline, "Missing chunk was not repaired");
      await pause(75);
    }
  }
  const fresh = await actions.propose(owner, draft, undefined, taskId);
  for (let i = 0; i < 2; i++) {
    assert.equal(
      (await actions.decide(owner, fresh.id, fresh.hash, "approve")).status,
      "succeeded",
    );
  }
  assert.equal(simulatedWrites, 1);
  const seconds = Number(process.env.MYMUSE_SOAK_SECONDS ?? 0);
  assert(Number.isInteger(seconds) && seconds >= 0 && seconds <= 86400);
  // V8, the HTTP pool and the SQL client all commit cache pages during
  // first use. Exercise the exact measured workload before the clock
  // starts. Keep the warm-up visible and fail on any error or gap.
  const warmup = Number(process.env.MYMUSE_SOAK_WARMUP_SECONDS ?? 0);
  assert(Number.isInteger(warmup) && warmup >= 0 && warmup <= 1800);
  const warmStart = performance.now();
  const round = async (i: number, measured: boolean) => {
    const batch = await Promise.all([
      Promise.all(Array.from({ length: 4 }, () => ask(measured))),
      change("橘猫手术已经预约星河动物医院，第" + i + "号诊室"),
    ]);
    for (const res of batch[0])
      if (res !== null) assert(res.revision === revision || res.revision === revision - 1);
  };
  let warmRounds = 0;
  let warmMark = warmStart;
  let warmWall = Date.now();
  while (performance.now() - warmStart < warmup * 1000) {
    await round(warmRounds++, false);
    await pause(interval);
    const now = Date.now();
    assert(now >= warmWall && now - warmWall <= 30000, "Interrupted preheating run");
    warmWall = now;
    if (performance.now() - warmMark >= 30000) {
      warmMark = performance.now();
      const mem = process.memoryUsage();
      console.log(
        JSON.stringify({
          warmSeconds: (warmMark - warmStart) / 1000,
          warmRounds,
          at: new Date(),
          rss: mem.rss,
          heapBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          activeResources: process.getActiveResourcesInfo().length,
        }),
      );
    }
  }
  const warmSeconds = (performance.now() - warmStart) / 1000;
  assert.equal(degraded, 0);
  // Do not mix setup, destructive repair drills or cold queries into the
  // initial comparison window. Preserve separate evidence for startup.
  const setup = {
    readsStarted,
    paused,
    degraded,
    observedChanges: visible.length,
    warmSeconds,
    warmRounds,
    warmup,
    rss: process.memoryUsage.rss(),
  };
  readsStarted = 0;
  paused = 0;
  degraded = 0;
  counters.ok = 0;
  for (const h of [latencies, visible, httpWindow, visibleWindow]) h.clear();
  const started = performance.now();
  const wall = Date.now();
  let lastWall = wall;
  let maxGapMs = 0;
  let offlineMs = 0;
  let lastSample = started;
  let nextSentinel = started + 600000;
  let sentinels = 0;
  let burstRounds = 0;
  let backlogSince = 0,
    longestBacklogMs = 0;
  const windowMs = Math.min(900000, (seconds * 1000) / 4);
  firstUntil = started + windowMs;
  lastFrom = started + seconds * 1000 - windowMs;
  console.log(
    JSON.stringify({
      startedAt: new Date(wall),
      setup,
      schema: 2,
      metrics: "fixed-bins-v1",
      revision: process.env.MYMUSE_BENCH_REVISION?.match(/^[a-f0-9]{40}$/)?.[0] ?? null,
      seconds,
      interval,
      bursts,
      rateLimit: process.argv.includes("--isolated-throughput") ? 6000 : 120,
    }),
  );
  for (let i = 0; seconds ? performance.now() - started < seconds * 1000 : i < 5; i++) {
    await round(warmRounds + i, true);
    if (
      counters.timeout + counters.serverError + counters.rateLimited >=
      Math.max(4, readsStarted * 0.01)
    )
      throw Error("Aborting excessive availability errors: " + JSON.stringify(counters));
    const now = performance.now();
    const gap = Date.now() - lastWall;
    lastWall += gap;
    maxGapMs = Math.max(maxGapMs, gap);
    if (gap > 30000) offlineMs += gap;
    if (now >= nextSentinel) {
      const check = await ask();
      assert.equal(check.revision, revision);
      assert(
        check.vectorRecall && check.related.includes(key) && !check.retrieval.incomplete,
        "Sentinel missed committed revision",
      );
      assert.equal((await pgSearch(db, agentCoreUrl, owner, "sibling", query)).scores.size, 0);
      sentinels++;
      nextSentinel += 600000;
    }
    const hot = bursts && now - started >= 900000 && (now - started) % 900000 < 60000;
    if (hot) burstRounds++;
    if (seconds) await pause(hot ? Math.floor(interval / 4) : interval);
    if (performance.now() - lastSample >= 30000) {
      lastSample = performance.now();
      const pending = await db.query<{ n: string }>(
        "SELECT count(*) AS n FROM memory_outbox WHERE processed_at IS NULL AND next_attempt_at <= now()",
      );
      if (Number(pending.rows[0].n) > 0) {
        if (!backlogSince) backlogSince = lastSample;
        longestBacklogMs = Math.max(longestBacklogMs, lastSample - backlogSince);
      } else backlogSince = 0;
      const mem = process.memoryUsage();
      console.log(
        JSON.stringify({
          elapsed: Math.floor((lastSample - started) / 1000),
          writes: i + 1,
          requests: latencies.length,
          at: new Date(),
          readsStarted,
          counters,
          paused,
          degraded,
          sentinels,
          burstRounds,
          maxGapMs,
          offlineMs,
          backlog: Number(pending.rows[0].n),
          httpP95: httpWindow.quantile(95),
          visibleP95: visibleWindow.quantile(95),
          heapTotalBytes: mem.heapTotal,
          arrayBufferBytes: mem.arrayBuffers,
          nativeContexts: getHeapStatistics().number_of_native_contexts,
          activeResources: process.getActiveResourcesInfo().length,
          rss: mem.rss,
          heapBytes: mem.heapUsed,
          externalBytes: mem.external,
          osFreeBytes: freemem(),
          userCpuUs: process.cpuUsage().user,
          visibleMax: visible.max,
        }),
      );
      visibleWindow.clear();
      httpWindow.clear();
    }
  }
  const measuredEnd = new Date();
  const sampledSeconds = (performance.now() - started) / 1000;
  const measuredReads = readsStarted;
  const httpMs = latencies.summary();
  const visibleMs = visible.summary();
  const a = first.quantile(95);
  const b = last.quantile(95);
  firstUntil = -Infinity;
  lastFrom = Infinity;
  assert.equal(measuredReads, 4 * visibleMs.n + sentinels);
  assert.equal(measuredReads, httpMs.n);
  const sampleCounters = { ...counters };
  const sampleDegraded = degraded;
  const samplePaused = paused;
  assert.equal(
    measuredReads,
    Object.values(sampleCounters).reduce((x, y) => x + y, 0),
  );
  await change("取消", "retracted");
  const final = await ask();
  assert(!final.related.includes(key));
  const reconciliation = await db.query<{ backlog: number; orphan: number; active: number }>(
    `
   SELECT
     (SELECT count(*)::int FROM memory_outbox WHERE owner=$1 AND agent_id='default' AND processed_at IS NULL AND next_attempt_at<=now()) AS backlog,
     (SELECT count(*)::int FROM memory_chunks WHERE owner=$1 AND agent_id='default' AND fact_key=$2) AS orphan,
     (SELECT count(*)::int FROM memory_projection WHERE owner=$1 AND agent_id='default' AND fact_key=$2 AND usable) AS active`,
    [owner, key],
  );
  assert.deepEqual(reconciliation.rows[0], { backlog: 0, orphan: 0, active: 0 });
  console.log(
    JSON.stringify({
      embedded,
      endedAt: measuredEnd,
      reconciledAt: new Date(),
      terminatedCleanly: true,
      counters: sampleCounters,
      trend: { windowMs, firstP95: a, lastP95: b, ratio: a && b ? b / a : null },
      reconciliation: reconciliation.rows[0],
      longestBacklogMs,
      index: process.env.MYMUSE_PG_BOUNDED === "on" ? "bounded" : "classic",
      maxGapMs,
      offlineMs,
      sentinels,
      burstRounds,
      readsStarted: measuredReads,
      paused: samplePaused,
      degraded: sampleDegraded,
      wallSeconds: (measuredEnd.getTime() - wall) / 1000,
      seconds: sampledSeconds,
      httpMs,
      visibleMs,
      legacyMigration: true,
      futureHidden: true,
      repairedTwice: true,
      simulatedWrites,
      siblingHits: sibling.scores.size,
      exactChecked: true,
      unchangedPrefixChecked: true,
      outsideHits: outside.scores.size,
      retracted: true,
    }),
  );
} finally {
  await stop();
  server.close();
  await agent.stop();
  await db.close();
  process.chdir(root);
  await rm(dataDir, { recursive: true, force: true });
}
