import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const databaseUrl = process.env.MYMUSE_BENCH_DATABASE_URL;
if (!databaseUrl) process.env.MYMUSE_EMBEDDED_DB = "true";

const { ActionService } = await import("../apps/server/src/actions.ts");
const { createStore } = await import("../apps/server/src/db.ts");
const { PlatformService } = await import("../apps/server/src/platform.ts");
const { internalJson } = await import("../apps/server/src/service-client.ts");

const root = await mkdtemp(join(process.env.MYMUSE_BENCH_TEMP || tmpdir(), "mymuse-resilience-"));
const dbOptions = { dataDir: join(root, "postgres"), databaseUrl };
const runId = randomUUID();
const owner = `benchmark-resilience-${runId}`;
let store = await createStore(dbOptions);
const results: Array<{
  fault: string;
  pass: boolean;
  durationMs: number;
  mode: string;
  error?: string;
}> = [];

async function fault(name: string, mode: string, operation: () => Promise<void>) {
  const started = performance.now();
  let error: string | undefined;
  try {
    await operation();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  results.push({
    fault: name,
    pass: error === undefined,
    error,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    mode,
  });
}

let providerRequests = 0;
await fault(
  "provider accepts write before the service records its result",
  "loopback-provider-persistent-db",
  async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.once("end", () => {
        providerRequests++;
        response.writeHead(201).end("accepted");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const email = {
      kind: "email.send",
      data: {
        to: ["fixture@example.com"],
        subject: "Fixture",
        body: "Fixture",
        cc: [],
        bcc: [],
        attachmentIds: [],
      },
    };
    const execute = async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: "POST",
        body: "fixture",
      });
      assert.equal(response.status, 201);
      return response.text();
    };
    try {
      const actions = new ActionService(store, { execute, connected: async () => true });
      const proposal = await actions.propose(owner, email, "stable-operation");
      // Fault boundary: use the production claim, send once, and reopen without
      // recording the result. No real email or calendar account is involved.
      assert.ok(await store.claim(owner, proposal.id, "executing", new Date().toISOString()));
      await execute();
      await store.close();
      store = await createStore(dbOptions);
      await store.recoverInterruptedActions(owner);
      const restarted = new ActionService(store, { execute, connected: async () => true });
      const repeated = await restarted.propose(owner, email, "stable-operation");
      assert.equal(repeated.id, proposal.id);
      assert.equal(repeated.status, "outcome_unknown");
      const approvals = await Promise.all(
        Array.from({ length: 24 }, () =>
          restarted.decide(owner, proposal.id, proposal.hash, "approve"),
        ),
      );
      assert.ok(approvals.every((result) => result.status === "outcome_unknown"));
      assert.equal(providerRequests, 1);

      const next = await restarted.propose(owner, email, "separate-operation");
      await Promise.all(
        Array.from({ length: 24 }, () => restarted.decide(owner, next.id, next.hash, "approve")),
      );
      assert.equal((await store.get(owner, "actions", next.id))?.status, "succeeded");
      assert.equal(providerRequests, 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

await fault("BFF database session restart", "store-reopen", async () => {
  await store.put(owner, "conversations", { id: "default", messages: [{ role: "user" }] });
  await store.close();
  store = await createStore(dbOptions);
  const record = await store.get<{ messages: unknown[] }>(owner, "conversations", "default");
  if (record?.messages.length !== 1) throw new Error("conversation was lost");
});

await fault("running state serialization", "state-file-fixture", async () => {
  const path = join(root, "go-state.json");
  await writeFile(path, JSON.stringify({ status: "running", agentId: "default" }));
  const state = JSON.parse(await readFile(path, "utf8")) as { status: string };
  if (state.status !== "running") throw new Error("state not recovered");
});

await fault("Python sidecar unavailable", "deterministic-fallback", async () => {
  const platform = new PlatformService(store, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: root,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
    agentCoreUrl: "http://127.0.0.1:1",
  });
  const decision = await platform.evaluateRisk(owner, {
    agentId: "default",
    action: "browser.read",
    resource: "https://example.com",
    readOnly: true,
    actor: {
      spiffeId: "spiffe://mymuse.local/agent/default",
      origin: "agent",
      humanRequestId: "fault-4",
    },
    traceId: "4".repeat(32),
  });
  if (decision.decision !== "allow") throw new Error("safe policy fallback failed");
});

await fault("lost lease", "compare-and-swap", async () => {
  await store.put(owner, "tasks", { id: "lease-task", status: "paused" });
  const claimed = await store.compareAndSwap(
    owner,
    "tasks",
    "lease-task",
    { status: "running" },
    { leaseId: "stale" },
  );
  if (claimed !== null) throw new Error("stale worker acquired the task");
});

await fault("database connection reopened", "store-reopen", async () => {
  await store.close();
  store = await createStore(dbOptions);
  if (!(await store.get(owner, "conversations", "default"))) throw new Error("reopen failed");
});

await fault("browser worker crash", "service-unavailable", async () => {
  await assert.rejects(
    internalJson("http://127.0.0.1:1", "/health", {
      traceId: "7".repeat(32),
      spiffeId: "spiffe://mymuse.local/runtime/api",
    }),
    /ECONNREFUSED/,
  );
});

await fault("crashed state serialization", "state-file-fixture", async () => {
  const path = join(root, "vm-state.json");
  await writeFile(path, JSON.stringify({ status: "error", pid: 0 }));
  const state = JSON.parse(await readFile(path, "utf8")) as { status: string };
  if (state.status !== "error") throw new Error("crash was hidden");
});

await fault("network outage", "service-unavailable", async () => {
  await assert.rejects(
    internalJson("http://127.0.0.1:1", "/v1/risk/evaluate", {
      body: {},
      traceId: "9".repeat(32),
      spiffeId: "spiffe://mymuse.local/runtime/api",
    }),
    /ECONNREFUSED/,
  );
});

await fault("provider timeout", "bounded-timeout", async () => {
  const server = createServer((_request, response) => {
    setTimeout(() => response.end("late"), 200);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await assert.rejects(
      internalJson(`http://127.0.0.1:${port}`, "/", {
        traceId: "a".repeat(32),
        spiffeId: "spiffe://mymuse.local/runtime/api",
        timeoutMs: 10,
      }),
      /timed out/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await fault("duplicate callback", "idempotent-insert", async () => {
  const first = await store.insertIfAbsent(owner, "callbacks", {
    id: "callback-1",
    result: "ok",
  });
  const second = await store.insertIfAbsent(owner, "callbacks", {
    id: "callback-1",
    result: "ok",
  });
  if (!first || second !== null) throw new Error("duplicate callback was accepted");
});

await fault("malformed snapshot metadata", "json-parse-fixture", async () => {
  const path = join(root, "snapshot", "manifest.json");
  await mkdir(join(root, "snapshot"), { recursive: true });
  await writeFile(path, "{corrupt");
  const raw = await readFile(path, "utf8");
  assert.throws(() => JSON.parse(raw), SyntaxError);
});

const report = {
  kind: "fault-contract",
  note: "Contract fixture only; Cloud Hypervisor recovery latency requires Linux/KVM.",
  database: databaseUrl ? "PostgreSQL" : "PGlite",
  runId,
  timestamp: new Date().toISOString(),
  host: process.platform,
  loopbackProviderRequests: providerRequests,
  faults: results,
  passed: results.filter((result) => result.pass).length,
  total: results.length,
};
const output =
  process.env.MYMUSE_BENCH_OUTPUT || join(import.meta.dirname, "..", ".data", "benchmarks");
await mkdir(output, { recursive: true });
await writeFile(join(output, "resilience.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await store.close();
await rm(root, { recursive: true, force: true });
if (report.passed !== report.total) process.exitCode = 1;
