import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { AgentTask } from "../packages/domain/src/agent.ts";

const base = new URL(process.env.MYMUSE_TWO_VM_API ?? "http://127.0.0.1:8787");
if (
  base.protocol !== "https:" &&
  !(base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname))
)
  throw new Error("Use an HTTPS API address or a local loopback API.");
const source = "default";
const destination = process.env.MYMUSE_TWO_VM_RECEIVER ?? "secondary";
if (destination === source || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(destination))
  throw new Error("Set a distinct MYMUSE_TWO_VM_RECEIVER registered on the test deployment.");
const output = resolve(process.env.MYMUSE_TWO_VM_REPORT ?? ".data/benchmarks/two-vm-smoke.json");
const marker = `mymuse-${randomBytes(8).toString("hex")}`;
const files = { html: "phase-one.html", ram: "/dev/shm/mymuse-two-vm-marker" };
let token = process.env.MYMUSE_TWO_VM_SESSION_TOKEN;
const suppliedToken = !!token;
let testTask: string | undefined;
const ownedMachines = new Set<string>();
const checks: { name: string; elapsedMs: number }[] = [];
const cleanupErrors: string[] = [];
let currentCheck = "preflight";

class HttpError extends Error {
  constructor(
    method: string,
    pathname: string,
    public readonly status: number,
  ) {
    super(`${method} ${pathname} returned HTTP ${status}`);
  }
}

async function request<T>(path: string, body?: object, explicitMethod?: string): Promise<T> {
  const method = explicitMethod ?? (body ? "POST" : "GET");
  const response = await fetch(new URL(path, base), {
    method,
    redirect: "error",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) throw new HttpError(method, path, response.status);
  return (await response.json()) as T;
}

const machine = <T>(id: string, action: string, body: object = {}) =>
  request<T>(`/api/platform/machines/${id}/${action}`, body);

async function exec(id: string, command: string) {
  const reply = await machine<{ output: string; exitCode: number; timedOut?: boolean }>(
    id,
    "exec",
    {
      command,
      timeoutMs: 4_000,
    },
  );
  assert.equal(reply.exitCode, 0, "guest command exit status");
  assert.ok(!reply.timedOut);
  return reply.output.trim();
}

async function ready(id: string) {
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      assert.equal(await exec(id, "printf MyMuseReady"), "MyMuseReady");
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await setTimeout(500);
    }
  }
}

async function check(name: string, run: () => Promise<void>) {
  currentCheck = name;
  const start = performance.now();
  await run();
  checks.push({ name, elapsedMs: Math.round(performance.now() - start) });
  console.log(`${name} passed`);
}

async function writePage(id: string, content: string) {
  await machine(id, "file-write", {
    path: files.html,
    text: `<title>MyMuse VM test</title><main>${content}</main>`,
  });
}

async function readPage(id: string, expected: string, foreign: string) {
  const page = await machine<{ title: string; text: string }>(id, "browser-read", {
    url: `workspace:/${files.html}`,
  });
  assert.equal(page.title, "MyMuse VM test");
  assert.ok(page.text.includes(expected), "rendered own marker");
  assert.ok(!page.text.includes(foreign), "foreign marker absent");
}

const report = {
  kind: "mymuse-two-vm-smoke",
  startedAt: new Date().toISOString(),
  source,
  destination,
  checks,
  cleanupErrors,
  failure: null as string | null,
  restoreToGuestReadyMs: null as number | null,
};
try {
  if (!token) {
    const login = await request<{ token: string }>("/api/session", {
      accessKey: process.env.MYMUSE_TWO_VM_ACCESS_KEY,
    });
    token = login.token;
  }
  const configured = await request<{ provider: string; agentIds: string[] }>(
    "/api/platform/agents",
  );
  assert.equal(configured.provider, "cloud-hypervisor");
  assert.ok(configured.agentIds.includes(source) && configured.agentIds.includes(destination));
  const infra = await request<{ provider: string; configured: boolean }>("/api/platform/status");
  assert.equal(infra.configured, true);
  assert.equal(infra.provider, "cloud-hypervisor");
  for (const id of [source, destination]) {
    const state = await machine<{ status: string }>(id, "status");
    assert.equal(state.status, "missing", "Run against a fresh Infra DATA_DIR with unused VM IDs");
  }

  await check("Both guest services are ready", async () => {
    for (const id of [source, destination]) {
      ownedMachines.add(id);
      const state = await machine<{ status: string }>(id, "start");
      assert.equal(state.status, "running");
      await ready(id);
    }
  });
  const sourceMark = `${marker}-first`;
  const destinationMark = `${marker}-second`;
  await check("Both browsers use separate guest files", async () => {
    await writePage(source, sourceMark);
    await assert.rejects(machine(destination, "file-read", { path: files.html }), { status: 404 });
    await assert.rejects(
      machine(destination, "browser-read", { url: `workspace:/${files.html}` }),
      { status: 404 },
    );
    await writePage(destination, destinationMark);
    await readPage(source, sourceMark, destinationMark);
    await readPage(destination, destinationMark, sourceMark);
  });

  await check("Snapshot restores one guest's disk and RAM state", async () => {
    const inspect = `cat /proc/sys/kernel/random/boot_id ${files.ram}`;
    await exec(source, `printf '%s\\n' '${sourceMark}' > ${files.ram} && sync`);
    const before = await exec(source, inspect);
    const snapshot = await machine<{ id: string }>(source, "snapshot");
    assert.ok(snapshot.id);
    const mutated = `${marker}-after`;
    await writePage(source, mutated);
    await exec(source, `printf '%s\\n' '${mutated}' > ${files.ram} && sync`);
    await machine(source, "stop");
    const restoreStarted = performance.now();
    await machine(source, "restore", { snapshotId: snapshot.id });
    await ready(source);
    report.restoreToGuestReadyMs = Math.round(performance.now() - restoreStarted);
    assert.equal(await exec(source, inspect), before, "kernel boot ID and RAM marker");
    const restoredTab = await machine<{ text: string }>(source, "browser-read");
    assert.ok(restoredTab.text.includes(sourceMark), "existing Chromium tab after restore");
    await readPage(source, sourceMark, mutated);
    await readPage(destination, destinationMark, sourceMark);
  });

  await check("Owner can transfer a paused task exactly once", async () => {
    const task = await request<AgentTask>("/api/agent/tasks", {
      kind: "plan",
      title: marker,
      prompt: "计划整理本次测试的本地标记。",
      requestId: marker,
    });
    testTask = task.id;
    const path = `/api/agent/tasks/${task.id}`;
    const paused = await request<AgentTask>(`${path}/control`, { action: "pause" });
    assert.equal(paused.status, "paused");
    const payload = {
      toAgentId: destination,
      expectedAgentId: source,
      expectedAssignmentVersion: 0,
    };
    const transferred = await request<AgentTask>(`${path}/handoff`, payload);
    assert.equal(transferred.agentId, destination);
    assert.equal(transferred.assignmentVersion, 1);
    assert.deepEqual(transferred.plan, paused.plan);
    assert.ok(transferred.state.handoff);
    await assert.rejects(request(`${path}/handoff`, payload), { status: 409 });
  });
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown test failure";
  report.failure = `${currentCheck}: ${message}`;
} finally {
  if (testTask) {
    await request(`/api/agent/tasks/${testTask}/control`, { action: "cancel" }).catch(() =>
      cleanupErrors.push("Could not cancel the verification task"),
    );
  }
  for (const id of ownedMachines) {
    await machine(id, "stop").catch(() => cleanupErrors.push(`Could not stop ${id}`));
  }
  if (token && !suppliedToken) {
    await request("/api/session", undefined, "DELETE").catch(() =>
      cleanupErrors.push("Could not close the verification session"),
    );
  }
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  if (report.failure || cleanupErrors.length) {
    console.error(report.failure ?? cleanupErrors.join("\n"));
    process.exitCode = 1;
  }
}
