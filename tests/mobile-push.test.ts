import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { FeedbackQueue } from "../apps/mobile/src/feedback-queue.ts";
import { commitment } from "../apps/server/src/commitment.ts";
import { createStore } from "../apps/server/src/db.ts";
import { availablePlan } from "../apps/server/src/engine/goal-availability.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import type { AgentService } from "../apps/server/src/engine/service.ts";
import { followGoals } from "../apps/server/src/followup.ts";
import { deliverPush, pushSettings } from "../apps/server/src/push.ts";
import { taskEvidence } from "../apps/server/src/task-evidence.ts";
import type { Goal } from "../packages/domain/src/agent.ts";

test("calendar changes, mobile delivery evidence and completion are independent", async (t) => {
  const db = await createStore();
  const old = process.env.MYMUSE_PUSH;
  t.after(async () => {
    if (old === undefined) delete process.env.MYMUSE_PUSH;
    else process.env.MYMUSE_PUSH = old;
    await db.close();
  });
  const owner = "mobile",
    key = randomBytes(32).toString("base64"),
    token = "ExpoPushToken[synthetic-0000001]";
  const agent = {
    db,
    config: { mode: "sample" },
    platform: {},
    workspace: {
      connection: async () => ({ id: "test" }),
      eventsPage: async () => ({ events: [] }),
    },
  } as unknown as AgentService;
  process.env.MYMUSE_PUSH = "false";
  await assert.rejects(pushSettings(db, owner, key, { action: "enable", token }));
  process.env.MYMUSE_PUSH = "true";
  await pushSettings(db, owner, key, { action: "enable", token });
  assert.ok(!JSON.stringify(await db.list(owner, "push-device")).includes(token));
  const through = today(Date.now() + 14 * 86400000);
  const plan = { action: "manual", value: "私人约定", requestId: crypto.randomUUID(), through };
  const save = async (body: object) =>
    commitment(agent, owner, { ...body, confirm: (await commitment(agent, owner, body)).version });
  const original = await save(plan);
  assert.ok(original.slot && original.revision);
  const tracked = original.revision;
  assert.equal(await taskEvidence(db, "other", tracked), null);
  assert.equal(await taskEvidence(db, owner, tracked + 999), null);
  const competing = await availablePlan(
    agent,
    owner,
    {
      title: "其他项目",
      description: "",
      milestones: [{ id: "step", title: "事项", done: false }],
    } as Goal,
    today(),
    through,
    30,
  );
  assert.ok(competing.slots[0].start >= original.slot.end);
  const move = {
    action: "reschedule",
    key: original.slot.id,
    revision: original.revision,
    through,
  };
  let persisted = "";
  const storage = {
    getItem: () => persisted || null,
    setItem: (_: string, data: string) => {
      persisted = data;
    },
  };
  const scope = "1".repeat(64);
  const pending = new FeedbackQueue(scope, storage);
  pending.enqueue({ action: "done", key: original.slot.id, revision: tracked, confirm: true });
  const changed = await save(move);
  const outcomes: string[] = [];
  await pending.flush(
    async (body) => {
      await commitment(agent, owner, body);
    },
    (_, result) => outcomes.push(result),
  );
  assert.deepEqual(outcomes, ["conflict"]);
  assert.ok(changed.slot && changed.slot.start >= original.slot.end);
  assert.equal((await taskEvidence(db, owner, tracked))?.due?.toISOString(), changed.slot.start);
  await assert.rejects(commitment(agent, owner, move));
  let calls = 0,
    proof: Record<string, string> = {};
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith("getReceipts"))
      return Response.json({ data: { t1: { status: "ok" } } });
    calls++;
    assert.ok(!String(init?.body).includes(plan.value));
    const [payload] = JSON.parse(String(init?.body));
    assert.equal(payload.ttl, 3600);
    proof = payload.data;
    return Response.json({ data: [{ status: "ok", id: "t1" }] });
  };
  const now = Date.parse(changed.slot.start);
  await followGoals(db, Date.parse(original.slot.start));
  await deliverPush(db, key, Date.parse(original.slot.start), send);
  assert.equal(calls, 0);
  await followGoals(db, now);
  const before = await db.list<{ since: number }>(owner, "push-device");
  await pushSettings(db, owner, key, { action: "enable", token });
  assert.equal((await db.list<{ since: number }>(owner, "push-device"))[0].since, before[0].since);
  await Promise.all([deliverPush(db, key, now, send), deliverPush(db, key, now, send)]);
  assert.equal(calls, 1);
  assert.equal((await pushSettings(db, owner, key)).accepted, 0);
  await deliverPush(db, key, now + 16 * 60000, send);
  assert.equal((await pushSettings(db, owner, key)).accepted, 1);
  assert.equal((await pushSettings(db, owner, key)).opened, 0);
  await assert.rejects(pushSettings(db, "other", key, { action: "opened", ...proof }));
  await pushSettings(db, owner, key, { action: "opened", ...proof });
  assert.equal((await pushSettings(db, owner, key)).opened, 1);
  const opened = (await taskEvidence(db, owner, tracked))?.reminders[0];
  assert.ok(opened?.openedAt && opened.opened && opened.receiptAt);
  await pushSettings(db, owner, key, { action: "opened", ...proof });
  assert.deepEqual((await taskEvidence(db, owner, tracked))?.reminders[0], opened);
  assert.ok(changed.revision);
  pending.enqueue({
    action: "done",
    key: changed.slot.id,
    revision: changed.revision,
    confirm: true,
  });
  let applied = false;
  await pending.flush(
    async (body) => {
      const r = await commitment(agent, owner, body);
      applied = r.done === true && !r.replayed;
      throw Error("lost response");
    },
    () => assert.fail(),
  );
  assert.ok(applied);
  const restarted = new FeedbackQueue(scope, storage);
  let replay = false;
  await restarted.flush(
    async (body) => {
      const r = await commitment(agent, owner, body);
      replay = r.done === true && r.replayed;
    },
    (_, result) => outcomes.push(result),
  );
  assert.ok(replay);
  assert.deepEqual(outcomes, ["conflict", "saved"]);
  await followGoals(db, now + 3 * 86400000);
  await deliverPush(db, key, now + 3 * 86400000, send);
  assert.equal(calls, 1);
  const usage = await pushSettings(db, owner, key);
  assert.equal(usage.completed, 1);
  assert.equal(usage.scheduled, 2);
  assert.equal(usage.activeDays, 1);
  for (const reason of ["invalid", "timeout"]) {
    const next = await save({ ...plan, requestId: crypto.randomUUID() });
    assert.ok(next.slot);
    const due = Date.parse(next.slot.start);
    await followGoals(db, due);
    let hits = 0;
    const fail: typeof fetch = async () => {
      hits++;
      if (reason === "timeout") throw Error("network");
      return Response.json({
        data: [{ status: "error", details: { error: "DeviceNotRegistered" } }],
      });
    };
    await deliverPush(db, key, due, fail);
    await deliverPush(db, key, due, fail);
    assert.equal(hits, 1);
    const stats = await pushSettings(db, owner, key);
    if (reason === "invalid") {
      assert.equal(stats.devices?.length, 0);
      await pushSettings(db, owner, key, { action: "enable", token });
    }
    await commitment(agent, owner, {
      action: "done",
      revision: next.revision,
      key: next.slot.id,
      confirm: true,
    });
  }
  assert.equal((await pushSettings(db, owner, key)).failed, 2);
  const evidence = await taskEvidence(db, owner, tracked);
  assert.equal(evidence?.status, "done");
  assert.ok(evidence?.completed);
  assert.equal(evidence.reminders.length, 1);
  assert.equal(evidence.reminders[0].delivery, "accepted");
  for (const secret of [token, plan.value, proof.proof, proof.id, changed.slot.id])
    assert.ok(!JSON.stringify(evidence).includes(secret));
});
