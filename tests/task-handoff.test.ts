import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { TaskWorker } from "../apps/server/src/engine/worker.ts";
import type { AgentTask, RunEvent } from "../packages/domain/src/agent.ts";
import { browserFixture } from "./helpers/browser.ts";

const owner = "local-user";
const input = { toAgentId: "secondary", expectedAgentId: "default", expectedAssignmentVersion: 0 };

async function handoffFixture(t: TestContext) {
  const fixture = await browserFixture(t, () => ({ data: {} }));
  const databaseUrl = process.env.MYMUSE_HANDOFF_TEST_DATABASE_URL;
  const db = databaseUrl ? await createStore({ databaseUrl }) : fixture.db;
  const server = await createApp(db, {
    ...fixture.config,
    machineAgentIds: ["default", "secondary"],
  });
  t.after(async () => {
    await server.agent.stop();
    if (db !== fixture.db) await db.close();
  });
  return { db, server };
}

test("only the owner can transfer a task, once, with its checkpoint", async (t) => {
  const { db, server } = await handoffFixture(t);
  const token = await server.auth.session();
  const delegate = (id: string, request = input, authenticated = true) =>
    server.app.request(`/api/agent/tasks/${id}/handoff`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authenticated ? { Authorization: `Bearer ${token.token}` } : {}),
      },
      body: JSON.stringify(request),
    });
  const hidden = await server.agent.createTask(
    "somebody-else",
    { prompt: "Private work" },
    randomUUID(),
    true,
  );
  const task = await server.agent.createTask(
    owner,
    { prompt: "Prepare a summary" },
    randomUUID(),
    true,
  );
  const handoff = {
    lastProcessed: "Reviewed the draft",
    filesChanged: ["draft.txt"],
    unfinished: ["Verify the references"],
    openConclusions: ["Confirm the audience"],
  };
  await db.put(owner, "tasks", {
    ...task,
    agentId: undefined,
    assignmentVersion: undefined,
    state: {
      ...task.state,
      handoff,
      browserId: "old-browser",
      sessionId: "old-session",
      operations: { one: "receipt" },
    },
    artifactIds: ["artifact"],
  });
  assert.equal((await delegate(task.id, input, false)).status, 401);
  assert.equal((await delegate(hidden.id)).status, 404);
  assert.equal((await delegate(task.id, { ...input, toAgentId: "unregistered" })).status, 404);
  const race = await Promise.all(Array.from({ length: 3 }, () => delegate(task.id)));
  assert.deepEqual(race.map((response) => response.status).sort(), [200, 409, 409]);
  const moved = await server.agent.getTask(owner, task.id);
  assert.equal(moved.agentId, "secondary");
  assert.equal(moved.assignmentVersion, 1);
  assert.equal(moved.assignment?.fromAgentId, "default");
  assert.deepEqual(moved.state.handoff, handoff);
  assert.deepEqual(moved.state.operations, { one: "receipt" });
  assert.equal(moved.state.browserId, undefined);
  assert.equal(moved.state.sessionId, undefined);
  assert.deepEqual(moved.artifactIds, ["artifact"]);
  const events = (await server.agent.detail(owner, task.id)).events;
  assert.equal(events.filter((event) => event.title === "任务已交接").length, 1);

  await server.agent.control(owner, task.id, "resume");
  const worker = new TaskWorker(db, async (_owner, value, context) => {
    if (value.id !== task.id) return { status: value.status };
    assert.equal(value.agentId, "secondary");
    assert.deepEqual(value.state.handoff, handoff);
    await context.event("step", "The recipient resumed the task");
    return { status: "succeeded" };
  });
  await worker.tick();
  assert.equal((await server.agent.getTask(owner, task.id)).status, "succeeded");
  const recorded = await db.listByTaskId<RunEvent>(owner, "run-events", task.id);
  assert.ok(recorded.some((event) => event.kind === "step" && event.agentId === "secondary"));
});

test("handoff waits for the previous execution and blocks unresolved orphaned actions", {
  timeout: 15000,
}, async (t) => {
  const { db, server } = await handoffFixture(t);
  const task = await server.agent.createTask(owner, { prompt: "Continue work" });
  let announceStart: () => void = () => {};
  let releaseWorker: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    announceStart = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  const worker = new TaskWorker(db, async (_owner, value, context) => {
    if (value.id !== task.id) return { status: "paused" };
    announceStart();
    await release;
    await context.guard();
    return { status: "succeeded" };
  });
  const run = worker.tick();
  try {
    await started;
    await assert.rejects(server.agent.handoffTask(owner, task.id, input), { status: 409 });
    const paused = await server.agent.control(owner, task.id, "pause");
    assert.ok(paused.leaseId);
    await assert.rejects(server.agent.handoffTask(owner, task.id, input), { status: 409 });
    await assert.rejects(server.agent.control(owner, task.id, "resume"), { status: 409 });
  } finally {
    releaseWorker();
    await run;
  }
  assert.equal((await server.agent.getTask(owner, task.id)).leaseId, null);
  const orphan = randomUUID();
  for (const status of ["awaiting_review", "executing", "outcome_unknown"]) {
    await db.put(owner, "actions", { id: orphan, taskId: task.id, status });
    await assert.rejects(server.agent.handoffTask(owner, task.id, input), { status: 409 });
  }
  await db.put(owner, "actions", { id: orphan, taskId: task.id, status: "denied" });
  assert.equal((await server.agent.handoffTask(owner, task.id, input)).agentId, "secondary");
});

test("the external action review is written only while its originating lease is live", async (t) => {
  const { db, server } = await handoffFixture(t);
  const task = await server.agent.createTask(owner, { prompt: "Prepare an email" });
  const draft = {
    kind: "email.send",
    data: {
      to: ["fixture@example.com"],
      cc: [],
      bcc: [],
      subject: "Fixture",
      body: "Fixture",
      attachmentIds: [],
    },
  };
  const actions = new ActionService(db, {
    execute: async () => assert.fail("preparing a review must not send email"),
    connected: async () => true,
  });
  let checked = false;
  const worker = new TaskWorker(db, async (_owner, value, context) => {
    if (value.id !== task.id) return { status: "paused" };
    const proposal = await actions.propose(owner, draft, "before-pause", value.id, context.leaseId);
    assert.equal(proposal.status, "awaiting_review");
    await server.agent.control(owner, value.id, "pause");
    await assert.rejects(actions.propose(owner, draft, "after-pause", value.id, context.leaseId), {
      status: 409,
    });
    checked = true;
    return { status: "paused" };
  });
  await worker.tick();
  assert.equal(checked, true);
  assert.equal((await db.get<AgentTask>(owner, "tasks", task.id))?.status, "paused");
  assert.equal((await db.listByTaskId(owner, "actions", task.id)).length, 1);
});

test("lease recovery surfaces an uncertain provider receipt before any model step", async (t) => {
  const { db, server } = await handoffFixture(t);
  const task = await server.agent.createTask(owner, { prompt: "Continue after a crash" });
  const actionId = randomUUID();
  await db.put(owner, "actions", { id: actionId, taskId: task.id, status: "outcome_unknown" });
  await server.agent.worker.tick();
  const saved = await server.agent.getTask(owner, task.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.actionId, actionId);
  assert.match(saved.error ?? "", /outcome_unknown/);
  await assert.rejects(server.agent.control(owner, task.id, "retry"), { status: 409 });
  assert.equal((await db.listByTaskId(owner, "actions", task.id)).length, 1);
});
