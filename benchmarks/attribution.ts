import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { ChatThreadService } from "../apps/server/src/chat-threads.ts";
import { createStore } from "../apps/server/src/db.ts";
import { PlatformService } from "../apps/server/src/platform.ts";
import { agentSpiffeId, runtimeSpiffeId } from "../apps/server/src/service-client.ts";

const databaseUrl = process.env.MYMUSE_BENCH_DATABASE_URL;
if (!databaseUrl) process.env.MYMUSE_EMBEDDED_DB = "true";
const output =
  process.env.MYMUSE_BENCH_OUTPUT || join(import.meta.dirname, "..", ".data", "benchmarks");
const store = await createStore({ databaseUrl });
const owner = `benchmark-attribution-${randomUUID()}`;
const platform = new PlatformService(store, {
  mode: "sample",
  host: "127.0.0.1",
  port: 8787,
  publicUrl: "http://localhost:8787",
  dataDir: output,
  agentBackend: "sample",
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  allowedOrigins: [],
});
const threads = new ChatThreadService(store, platform.publishSync.bind(platform));
const total = 8000;
const concurrency = 50;
const origins = ["human", "agent", "scheduled"] as const;
const expected = Array.from({ length: total }, (_, index) => {
  const agentId = `agent-${index % 20}`;
  const origin = origins[index % origins.length] ?? "agent";
  return {
    agentId,
    actorSpiffeId: origin === "human" ? runtimeSpiffeId() : agentSpiffeId(agentId),
    origin,
    humanRequestId: `fixture-${index}`,
    action: "benchmark.action",
    resource: `fixture:${index}`,
    traceId: randomUUID().replaceAll("-", ""),
    result: "succeeded",
  };
});

try {
  const start = performance.now();
  for (let offset = 0; offset < total; offset += concurrency)
    await Promise.all(
      expected.slice(offset, offset + concurrency).map((item) => platform.recordAudit(owner, item)),
    );
  const elapsedMs = Math.round(performance.now() - start);
  const rowset = await store.query<{
    agent_id: string;
    actor_spiffe_id: string;
    origin: string;
    human_request_id: string;
    action: string;
    resource: string;
    trace_id: string;
    policy_version: string;
  }>("SELECT * FROM audit_events WHERE owner=$1", [owner]);
  const byResource = new Map(rowset.rows.map((row) => [row.resource, row]));
  const covered = expected.filter((item) => {
    const row = byResource.get(item.resource);
    return (
      row &&
      row.agent_id === item.agentId &&
      row.actor_spiffe_id === item.actorSpiffeId &&
      row.origin === item.origin &&
      row.human_request_id === item.humanRequestId &&
      row.action === item.action &&
      row.trace_id === item.traceId &&
      !!row.policy_version
    );
  }).length;

  const traceId = randomUUID().replaceAll("-", "");
  const first = await threads.create(owner, { name: "Alpha" }, traceId, "alpha");
  await platform.addMemory(
    owner,
    {
      agentId: "alpha",
      threadId: first.id,
      scope: "thread",
      layer: "task",
      text: "Scope probe",
      source: "benchmark",
      status: "observed",
    },
    traceId,
  );
  assert.equal((await platform.listMemories(owner, "alpha", { threadId: first.id })).length, 1);
  await assert.rejects(threads.get(owner, first.id, "beta"), { status: 404 });
  assert.equal((await platform.listMemories(owner, "beta", { scope: "all" })).length, 0);
  await assert.rejects(platform.threadContext(owner, "beta", first.id), { status: 404 });
  await assert.rejects(platform.threadContext("other-owner", "alpha", first.id), { status: 404 });

  const report = {
    kind: "attribution-concurrency",
    timestamp: new Date().toISOString(),
    host: hostname(),
    platform: process.platform,
    database: databaseUrl ? "PostgreSQL" : "PGlite",
    workflow: "PlatformService.recordAudit with sync publication; generated fixture actions",
    requested: total,
    recorded: rowset.rows.length,
    concurrency,
    covered,
    attributionCoverage: covered / total,
    elapsedMs,
    isolation: "positive owner scope and four negative thread/memory service assertions",
  };
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "attribution.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  assert.equal(rowset.rows.length, total);
  assert.equal(covered, total);
} finally {
  await store.close();
}
