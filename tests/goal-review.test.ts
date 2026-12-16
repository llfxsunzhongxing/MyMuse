import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import {
  previewSchedule,
  rescheduleGoal,
  reviewGoal,
  scheduleFor,
  today,
} from "../apps/server/src/engine/goal-review.ts";
import type { Goal } from "../packages/domain/src/agent.ts";

function fixture(): Goal {
  return {
    id: "g",
    title: "跨月计划",
    description: "",
    category: "Personal",
    createdAt: "2026-12-01T00:00:00Z",
    status: "active",
    schedule: scheduleFor("2027-03-01", "2026-12-01"),
    milestones: ["A", "B", "C"].map((id) => ({ id, title: id, done: false })),
  };
}
test("90 calendar days cross year boundaries with stable weekly checks and no deadline drift", () => {
  const g = fixture();
  const initial = reviewGoal(g, "2026-12-02");
  assert.deepEqual(
    initial.remaining.map((m) => m.baseline),
    ["2026-12-31", "2027-01-30", "2027-03-01"],
  );
  assert.equal(initial.reviewOn, "2026-12-08");
  assert.equal(reviewGoal(g, "2026-12-08").reviewOn, "2026-12-08");
  assert.equal(reviewGoal(g, "2026-12-09").reviewOn, "2026-12-15");
  g.milestones[0].done = true;
  const late = reviewGoal(g, "2027-02-10");
  assert.equal(late.phase, "behind");
  assert.equal(late.nextId, "B");
  assert.deepEqual(
    late.remaining.map((s) => s.suggested),
    ["2027-02-19", "2027-03-01"],
  );
  assert.equal(late.remaining[0].baseline, "2027-01-30");
  assert.equal(g.schedule?.target, "2027-03-01");
  assert.equal(reviewGoal(g, "2027-03-01").compressed, true);
  const overdue = reviewGoal(g, "2027-03-02");
  assert.equal(overdue.phase, "overdue");
  assert.ok(overdue.remaining.every((m) => !m.suggested));
});
test("paused, complete, empty and legacy goals require no inferred deadlines", () => {
  const g = fixture();
  g.status = "paused";
  assert.equal(reviewGoal(g).nextId, undefined);
  g.status = "completed";
  assert.equal(reviewGoal(g).phase, "completed");
  g.status = "active";
  delete g.schedule;
  assert.equal(reviewGoal(g).phase, "unscheduled");
  for (const m of g.milestones) m.done = true;
  assert.equal(reviewGoal(g).phase, "awaiting_confirmation");
  g.milestones = [];
  assert.equal(reviewGoal(g).phase, "needs_steps");
});
test("dates follow UTC+8 at midnight and validate leap days", () => {
  assert.equal(today(Date.parse("2028-02-28T16:00:00Z")), "2028-02-29");
  assert.throws(() => scheduleFor("2027-02-29", "2027-02-01"));
  assert.throws(() => scheduleFor("2027-01-01", "2027-01-02"));
});
test("rescheduling rejects stale and cross-owner edits and preserves completed milestones", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const goal = fixture();
  await db.put("owner", "goals", goal);
  const targetDate = today(Date.now() + 20 * 86400000);
  const old = { version: reviewGoal(goal).version, targetDate };
  await assert.rejects(rescheduleGoal(db, "other", "g", old), /未找到/);
  await db.setMilestoneDone("owner", "g", "A", true);
  await assert.rejects(rescheduleGoal(db, "owner", "g", old), /变化/);
  goal.milestones[0].done = true;
  const request = { version: reviewGoal(goal).version, targetDate };
  const results = await Promise.allSettled([
    rescheduleGoal(db, "owner", "g", request),
    rescheduleGoal(db, "owner", "g", request),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const stored = await db.get<Goal>("owner", "goals", "g");
  assert.ok(stored);
  assert.equal(stored.milestones[0].done, true);
  assert.equal(stored.review, undefined);
  assert.equal(reviewGoal(stored).remaining.length, 2);
  assert.equal(
    reviewGoal(stored).remaining[0].baseline,
    today(Date.parse(stored.schedule?.from ?? "") + 10 * 86400000),
  );
});

test("a changed schedule, finished milestone or elapsed deadline invalidates a pending send", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  let calls = 0;
  let clock = Date.parse("2027-01-01T00:00:00Z");
  const actions = new ActionService(db, {
    now: () => clock,
    connected: async () => true,
    execute: async () => {
      calls++;
      return "sent";
    },
  });
  const mail = {
    kind: "email.send",
    data: {
      subject: "进度",
      body: "准备确认",
      to: ["a@example.com"],
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  };
  for (const owner of ["update", "finish", "expiry", "ok"]) {
    const goal = fixture();
    clock = Date.parse("2027-03-01T15:55:00Z");
    await db.put(owner, "goals", goal);
    await db.put(owner, "tasks", { id: "t", goalId: goal.id, milestoneId: "A", status: "running" });
    const proposal = await actions.propose(owner, mail, undefined, "t");
    if (owner === "finish") await db.setMilestoneDone(owner, goal.id, "A", true);
    if (owner === "expiry") clock += 6 * 60000;
    if (owner === "update")
      await db.put(owner, "goals", { ...goal, schedule: scheduleFor("2027-04-01", "2026-12-01") });
    const outcome = await actions.decide(owner, proposal.id, proposal.hash, "approve");
    assert.equal(outcome.status, owner === "ok" ? "succeeded" : "failed");
  }
  assert.equal(calls, 1);
});

test("preview from before Beijing midnight cannot commit a different calendar schedule", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const goal = fixture();
  await db.put("owner", "goals", goal);
  const input = { version: reviewGoal(goal).version, targetDate: "2027-04-21" };
  const clock = t.mock.method(Date, "now", () => Date.parse("2027-04-01T15:59:59Z"));
  const before = await previewSchedule(db, "owner", goal.id, input);
  clock.mock.mockImplementation(() => Date.parse("2027-04-01T16:00:01Z"));
  const after = await previewSchedule(db, "owner", goal.id, input);
  assert.notEqual(before.version, after.version);
  assert.notDeepEqual(before.remaining, after.remaining);
  await assert.rejects(
    rescheduleGoal(db, "owner", goal.id, { ...input, previewVersion: before.version }),
    /预览已失效/,
  );
  assert.deepEqual((await db.get<Goal>("owner", "goals", goal.id))?.schedule, goal.schedule);
  const fresh = await rescheduleGoal(db, "owner", goal.id, {
    ...input,
    previewVersion: after.version,
  });
  assert.deepEqual(fresh.review, after);
});
