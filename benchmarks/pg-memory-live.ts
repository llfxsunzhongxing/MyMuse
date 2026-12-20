// Synthetic, isolated PostgreSQL and loopback BGE only. Never use the daily database.

import { once } from "node:events";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { mkdtemp, rm } from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";

const databaseUrl = process.env.MYMUSE_TEST_PG ?? "";
const embedded = process.argv.includes("--embedded");
if (embedded) process.env.MYMUSE_TEST_EMBEDDED_VECTOR = "true";
const pg = new URL(databaseUrl || "http://localhost");
const agentCoreUrl = process.env.MYMUSE_BENCH_URL;
if (!embedded)
  assert(pg.hostname === "127.0.0.1" && pg.pathname === "/mymuse_vector301" && pg.port === "55489");
assert(agentCoreUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(agentCoreUrl));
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
const latencies: number[] = [],
  visible: number[] = [];
async function ask() {
  const start = performance.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ text: query }),
    signal: AbortSignal.timeout(12000),
  });
  assert.equal(res.status, 200);
  const response = await res.json();
  latencies.push(performance.now() - start);
  return response;
}
async function change(value: string, status = "active") {
  await remember(db, owner, { key, expected: revision, value, status });
  revision++;
  const start = performance.now();
  while (performance.now() - start < 30000) {
    const result = await pgSearch(db, agentCoreUrl!, owner, "default", query);
    if (!result.scores.has(revision - 1) || visible.length === 0) {
      if (
        status === "retracted"
          ? !result.pending && !result.scores.has(revision)
          : result.scores.has(revision) && !result.incomplete
      ) {
        visible.push(performance.now() - start);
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
  const started = performance.now();
  let lastSample = started;
  for (let i = 0; seconds ? performance.now() - started < seconds * 1000 : i < 5; i++) {
    const batch = await Promise.all([
      Promise.all(Array.from({ length: 4 }, ask)),
      change("橘猫手术已经预约星河动物医院，第" + i + "号诊室"),
    ]);
    for (const res of batch[0]) assert(res.revision === revision || res.revision === revision - 1);
    if (seconds) await pause(2300);
    if (performance.now() - lastSample >= 30000) {
      lastSample = performance.now();
      console.log(
        JSON.stringify({
          elapsed: Math.floor((lastSample - started) / 1000),
          writes: i + 1,
          requests: latencies.length,
          rss: process.memoryUsage().rss,
          visibleMax: Math.max(...visible),
        }),
      );
    }
  }
  await change("取消", "retracted");
  const final = await ask();
  assert(!final.related.includes(key));
  const summary = (values: number[]) => {
    values.sort((a, b) => a - b);
    return {
      n: values.length,
      p95: Math.round(values[Math.ceil(values.length * 0.95) - 1]),
      max: Math.round(values.at(-1)!),
    };
  };
  console.log(
    JSON.stringify({
      embedded,
      seconds: (performance.now() - started) / 1000,
      httpMs: summary(latencies),
      visibleMs: summary(visible),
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
