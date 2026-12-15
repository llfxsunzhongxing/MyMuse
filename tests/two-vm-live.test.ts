import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import type { AgentTask } from "../packages/domain/src/agent.ts";
import { modelFixture } from "./helpers/model.ts";

const infraUrl = process.env.MYMUSE_LIVE_INFRA_URL;
const databaseUrl = process.env.MYMUSE_LIVE_DATABASE_URL;
test("a task checkpoints in one real guest and continues inside its recipient", {
  skip: !infraUrl || !databaseUrl,
  timeout: 150_000,
}, async (t) => {
  const endpoint = new URL(infraUrl as string);
  assert.equal(endpoint.hostname, "127.0.0.1", "use the isolated loopback Infra fixture");
  const directory = await mkdtemp(join(tmpdir(), "mymuse-two-vm-live-"));
  const owner = "local-user";
  const file = `handoff-${randomUUID()}.html`;
  const checkpoint = {
    lastProcessed: "Saved the first guest's HTML",
    filesChanged: [file],
    unfinished: ["Read recipient workspace and save its own HTML"],
    openConclusions: [],
  };
  const calls = [
    {
      name: "write_guest_file",
      arguments: { path: file, text: "<title>Source</title>First guest checkpoint" },
    },
    { name: "checkpoint_handoff", arguments: checkpoint },
    { name: "ask_user", arguments: { question: "Waiting for owner handoff" } },
    { name: "read_guest_file", arguments: { path: file } },
    {
      name: "write_guest_file",
      arguments: { path: file, text: "<title>Recipient</title>Second guest continuation" },
    },
    { name: "read_guest_page", arguments: { url: `workspace:/${file}` } },
    { name: "finish_task", arguments: { summary: "Recipient completed its own workspace" } },
  ];
  const model = await modelFixture(t, (index) => calls[index]);
  const db = await createStore({ databaseUrl });
  const server = await createApp(db, {
    mode: "sample",
    agentBackend: "model",
    model: "openai/fixture",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://127.0.0.1:8787",
    dataDir: directory,
    googleRedirectUri: "http://127.0.0.1:8787/api/google/callback",
    allowedOrigins: [],
    computerEnabled: false,
    taskWorkerEnabled: false,
    machineProvider: "cloud-hypervisor",
    machineAgentIds: ["default", "secondary"],
    infraUrl,
  });
  const machines: string[] = [];
  let taskId: string | undefined;
  const report = {
    kind: "two-vm-live-task-handoff",
    startedAt: new Date().toISOString(),
    provider: "cloud-hypervisor",
    model: "loopback protocol fixture",
    source: "default",
    recipient: "secondary",
    originalFileVisibleToRecipient: false,
    passed: false,
  };
  try {
    assert.equal((await server.platform.platformStatus()).provider, "cloud-hypervisor");
    for (const id of ["default", "secondary"]) {
      const state = await server.platform.platformAction(owner, id, "status", {}, randomUUID());
      assert.ok(["missing", "stopped"].includes(String(state.status)));
      await server.platform.platformAction(owner, id, "start", {}, randomUUID());
      machines.push(id);
      const deadline = Date.now() + 45_000;
      for (;;) {
        try {
          const ready = await server.platform.platformAction(
            owner,
            id,
            "exec",
            {
              command: "printf MyMuseReady",
              timeoutMs: 3_000,
            },
            randomUUID(),
          );
          assert.equal(ready.exitCode, 0);
          assert.equal(ready.output, "MyMuseReady");
          break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await setTimeout(500);
        }
      }
    }
    const task = await server.agent.createTask(
      owner,
      { prompt: "Complete the local guest workflow" },
      randomUUID(),
      true,
    );
    taskId = task.id;
    await server.agent.control(owner, task.id, "resume");
    await server.agent.worker.tick();
    const waiting = await server.agent.getTask(owner, task.id);
    assert.equal(waiting.status, "waiting_input", waiting.error ?? waiting.question);
    assert.deepEqual(waiting.state.handoff, checkpoint);
    await server.agent.control(owner, task.id, "pause");
    const moved = await server.agent.handoffTask(owner, task.id, {
      toAgentId: "secondary",
      expectedAgentId: "default",
      expectedAssignmentVersion: 0,
    });
    assert.deepEqual(moved.state.handoff, checkpoint);
    await server.agent.control(owner, task.id, "resume");
    await server.agent.worker.tick();
    const final = await server.agent.getTask(owner, task.id);
    assert.equal(final.status, "succeeded", final.error ?? final.question);
    assert.equal(final.agentId, "secondary");
    assert.equal(model.requests.length, calls.length);
    const afterRead = JSON.parse(model.requests[4]?.body ?? "{}").input as Record<
      string,
      unknown
    >[];
    const readOutputs = afterRead.filter((item) => item.type === "function_call_output");
    assert.match(JSON.stringify(readOutputs), /not found/i, "recipient has no source file");
    assert.match(model.requests[6]?.body ?? "", /Second guest continuation/);
    const source = await server.platform.platformAction(
      owner,
      "default",
      "file-read",
      { path: file },
      randomUUID(),
    );
    assert.match(String(source.text), /First guest checkpoint/);
    const recipient = await server.platform.platformAction(
      owner,
      "secondary",
      "file-read",
      { path: file },
      randomUUID(),
    );
    assert.match(String(recipient.text), /Second guest continuation/);
    const audited = await server.platform.audit(owner);
    assert.ok(
      audited.some(
        (row) =>
          row.action === "machine.browser-read" &&
          row.agent_id === "secondary" &&
          row.origin === "agent",
      ),
    );
    report.passed = true;
  } finally {
    await server.agent.stop();
    for (const id of machines) {
      await server.platform.platformAction(owner, id, "stop", {}, randomUUID());
    }
    if (taskId) {
      const task = await db.get<AgentTask>(owner, "tasks", taskId);
      if (task && !["succeeded", "cancelled"].includes(task.status))
        await server.agent.control(owner, taskId, "cancel");
    }
    const output = process.env.MYMUSE_LIVE_REPORT_DIR;
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(
        join(output, "two-vm-task-handoff.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
    await db.close();
  }
});
