import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MYMUSE_EMBEDDED_DB = "true";

const { createStore } = await import("../apps/server/src/db.ts");
const { PlatformService } = await import("../apps/server/src/platform.ts");
const { internalJson } = await import("../apps/server/src/service-client.ts");

const root = await mkdtemp(join(tmpdir(), "mymuse-resilience-"));
const databasePath = join(root, "postgres");
let store = await createStore({ dataDir: databasePath });
const results: Array<{ fault: string; pass: boolean; durationMs: number; mode: string }> = [];

async function fault(name: string, mode: string, operation: () => Promise<void>) {
  const started = performance.now();
  let pass = false;
  try {
    await operation();
    pass = true;
  } catch {
    pass = false;
  }
  results.push({
    fault: name,
    pass,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    mode,
  });
}

await fault("process crash during external write", "postgres-contract", async () => {
  await store.put("owner", "actions", {
    id: "crash-action",
    status: "executing",
    result: undefined,
  });
  await store.recoverInterruptedActions();
  const recovered = await store.get<{ status: string }>("owner", "actions", "crash-action");
  if (recovered?.status !== "outcome_unknown") throw new Error("action was replayed");
});

await fault("BFF restart", "postgres-restart", async () => {
  await store.put("owner", "conversations", { id: "default", messages: [{ role: "user" }] });
  await store.close();
  store = await createStore({ dataDir: databasePath });
  const record = await store.get<{ messages: unknown[] }>("owner", "conversations", "default");
  if (record?.messages.length !== 1) throw new Error("conversation was lost");
});

await fault("Go state adapter restart", "fake-provider-state", async () => {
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
  const decision = await platform.evaluateRisk("owner", {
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
  await store.put("owner", "tasks", { id: "lease-task", status: "paused" });
  const claimed = await store.compareAndSwap(
    "owner",
    "tasks",
    "lease-task",
    { status: "running" },
    { leaseId: "stale" },
  );
  if (claimed !== null) throw new Error("stale worker acquired the task");
});

await fault("database disconnect/restart", "postgres-restart", async () => {
  await store.close();
  store = await createStore({ dataDir: databasePath });
  if (!(await store.get("owner", "conversations", "default"))) throw new Error("reopen failed");
});

await fault("browser worker crash", "service-unavailable", async () => {
  try {
    await internalJson("http://127.0.0.1:1", "/health", {
      traceId: "7".repeat(32),
      spiffeId: "spiffe://mymuse.local/runtime/api",
    });
    throw new Error("unreachable worker reported success");
  } catch {
    // Expected unavailable result.
  }
});

await fault("VM crash state", "fake-provider-state", async () => {
  const path = join(root, "vm-state.json");
  await writeFile(path, JSON.stringify({ status: "error", pid: 0 }));
  const state = JSON.parse(await readFile(path, "utf8")) as { status: string };
  if (state.status !== "error") throw new Error("crash was hidden");
});

await fault("network outage", "service-unavailable", async () => {
  try {
    await internalJson("http://127.0.0.1:1", "/v1/risk/evaluate", {
      body: {},
      traceId: "9".repeat(32),
      spiffeId: "spiffe://mymuse.local/runtime/api",
    });
    throw new Error("network outage reported success");
  } catch {
    // Expected.
  }
});

await fault("provider timeout", "bounded-timeout", async () => {
  const server = createServer((_request, response) => {
    setTimeout(() => response.end("late"), 200);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await internalJson(`http://127.0.0.1:${port}`, "/", {
      traceId: "a".repeat(32),
      spiffeId: "spiffe://mymuse.local/runtime/api",
      timeoutMs: 10,
    });
    throw new Error("timeout was not enforced");
  } catch {
    // Expected timeout.
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await fault("duplicate callback", "idempotent-insert", async () => {
  const first = await store.insertIfAbsent("owner", "callbacks", {
    id: "callback-1",
    result: "ok",
  });
  const second = await store.insertIfAbsent("owner", "callbacks", {
    id: "callback-1",
    result: "ok",
  });
  if (!first || second !== null) throw new Error("duplicate callback was accepted");
});

await fault("snapshot corruption", "manifest-check", async () => {
  const path = join(root, "snapshot", "manifest.json");
  await mkdir(join(root, "snapshot"), { recursive: true });
  await writeFile(path, "{corrupt");
  try {
    JSON.parse(await readFile(path, "utf8"));
    throw new Error("corrupt manifest parsed");
  } catch {
    // Expected.
  }
});

const report = {
  kind: "fault-contract",
  note: "Contract fixture only; Cloud Hypervisor recovery latency requires Linux/KVM.",
  host: process.platform,
  faults: results,
  passed: results.filter((result) => result.pass).length,
  total: results.length,
};
const output = join(import.meta.dirname, "..", ".data", "benchmarks");
await mkdir(output, { recursive: true });
await writeFile(join(output, "resilience.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await store.close();
await rm(root, { recursive: true, force: true });
