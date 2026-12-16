import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import { reviewReminder } from "../apps/server/src/engine/review-reminder.ts";
import type { AgentTask, Goal } from "../packages/domain/src/agent.ts";
import { modelFixture } from "./helpers/model.ts";

test("recovery requires explicit delegation and result confirmation, rejects obsolete work", async (t) => {
  const { requests } = await modelFixture(t, () => ({
    name: "finish_task",
    arguments: { summary: "已整理验收清单" },
  }));
  const db = await createStore();
  const server = await createApp(db, {
    mode: "sample",
    agentBackend: "model",
    model: "openai/fixture",
    host: "127.0.0.1",
    port: 8787,
    publicUrl: "http://localhost:8787",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    dataDir: tmpdir(),
    allowedOrigins: [],
  });
  t.after(async () => {
    await server.agent.stop();
    await db.close();
  });
  const owner = "local-user";
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const { token } = await session.json();
  const post = async (path: string, body: object) =>
    server.app.request("/api/agent/" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  async function seed(id: string) {
    const now = Date.now();
    const goal: Goal = {
      id,
      title: "项目验收",
      description: "",
      category: "a",
      status: "active",
      createdAt: new Date(now).toISOString(),
      schedule: { from: today(now - 20 * 86400000), target: today(now + 10 * 86400000) },
      milestones: ["整理清单", "核对", "交接"].map((title) => ({ id: title, title, done: false })),
    };
    await db.put(owner, "goals", goal);
    const r = reviewReminder(goal, today(), () => false);
    assert.ok(r);
    await db.put(owner, "notifications", {
      id,
      topic: r.key,
      read: false,
      reviewVersion: r.version,
      reviewCycle: r.cycle,
      createdAt: new Date().toISOString(),
      body: r.body,
      title: r.title,
    });
    return {
      goal,
      version: r.version,
      delegate: () => post("notifications/" + id + "/delegate", { version: r.version }),
    };
  }
  const first = await seed("example");
  await assert.rejects(server.agent.delegateReview("other", "example", first.version), /变化/);
  assert.equal(
    (await post("notifications/example/delegate", { version: "0".repeat(64) })).status,
    409,
  );
  assert.equal((await db.listByGoalId(owner, "tasks", "example")).length, 0);
  const pair = await Promise.all([first.delegate(), first.delegate()]);
  const [a, b] = await Promise.all(pair.map((r) => r.json() as Promise<AgentTask>));
  assert.ok(a.id);
  assert.equal(a.id, b.id);
  assert.equal(a.milestoneId, "整理清单");
  const confirm = () => post("tasks/" + a.id + "/confirm-milestone", { confirm: true });
  assert.equal((await confirm()).status, 409);
  await server.agent.worker.tick();
  const saved = await server.agent.getTask(owner, a.id);
  assert.equal(saved.status, "succeeded", saved.error ?? undefined);
  assert.equal(saved.result, "已整理验收清单");
  assert.equal((await db.get<Goal>(owner, "goals", "example"))?.milestones[0].done, false);
  const checked = await confirm();
  assert.equal(checked.status, 200);
  const goal = (await checked.json()) as Goal;
  assert.deepEqual(
    goal.milestones.map((m) => m.done),
    [true, false, false],
  );
  assert.equal(goal.review?.nextId, "核对");
  assert.equal(goal.schedule?.target, first.goal.schedule?.target);
  assert.equal((await first.delegate()).status, 409);
  const changed = await seed("changed");
  const task = (await (await changed.delegate()).json()) as AgentTask;
  await db.setMilestoneDone(owner, "changed", "整理清单", true);
  await server.agent.worker.tick();
  assert.equal((await server.agent.getTask(owner, task.id)).status, "cancelled");
  assert.equal(requests.length, 1);
  const late = await seed("late");
  const returned = (await (await late.delegate()).json()) as AgentTask;
  await server.agent.worker.tick();
  assert.equal((await server.agent.getTask(owner, returned.id)).status, "succeeded");
  await db.put(owner, "goals", {
    ...late.goal,
    schedule: { from: today(), target: today(Date.now() + 30 * 86400000) },
  });
  assert.equal(
    (await post("tasks/" + returned.id + "/confirm-milestone", { confirm: true })).status,
    409,
  );
  assert.equal((await db.get<Goal>(owner, "goals", "late"))?.milestones[0].done, false);
});
