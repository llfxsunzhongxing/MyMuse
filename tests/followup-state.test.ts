import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import {
  followGoals,
  nextNotice,
  updateNotice,
  visibleNotifications,
} from "../apps/server/src/followup.ts";
import { remember } from "../apps/server/src/personal.ts";
import type { AgentNotification } from "../packages/domain/src/agent.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const day = (n: number) => new Date(Date.UTC(2025, 0, n, 4)).toISOString();
const at = (n: number) => Date.parse(day(n));
const goal = { layer: "goal", from: day(1), due: day(1), key: "寄件", value: "原计划" };
const notices = (owner: string) => db.list<AgentNotification>(owner, "notifications");
test("correction hides old content, retains the daily cap and resets implicit backoff", async () => {
  const owner = "change";
  await remember(db, owner, { ...goal, expected: 0 });
  await followGoals(db, at(1));
  const [first] = await visibleNotifications(db, owner);
  await remember(db, owner, { ...goal, expected: 1, value: "新计划", from: day(2) });
  assert.deepEqual(await visibleNotifications(db, owner), []);
  await assert.rejects(updateNotice(db, owner, first.id, "delivered"), /已变化/);
  await followGoals(db, at(2));
  const [second] = await visibleNotifications(db, owner);
  assert.equal(second.body, "新计划");
  assert.equal(second.goalRevision, 2);
  await remember(db, owner, { ...goal, expected: 2, value: "再次更正", from: day(2) });
  await followGoals(db, at(2));
  assert.equal((await notices(owner)).length, 2);
  await followGoals(db, at(3));
  assert.equal((await visibleNotifications(db, owner))[0].body, "再次更正");
  await remember(db, owner, { ...goal, expected: 3, status: "done", from: day(4) });
  assert.deepEqual(await visibleNotifications(db, owner), []);
  assert.equal((await notices(owner)).length, 3);
});
test("a muted topic remains resumable after edits, late delivery never overrides mute", async () => {
  const owner = "muted";
  await remember(db, owner, { ...goal, expected: 0 });
  await followGoals(db, at(1));
  const [first] = await visibleNotifications(db, owner);
  await updateNotice(db, owner, first.id, "mute");
  await remember(db, owner, { ...goal, expected: 1, value: "修改后的计划", from: day(2) });
  await updateNotice(db, owner, first.id, "delivered");
  await followGoals(db, at(5));
  assert.equal((await notices(owner)).length, 1);
  const [control] = await visibleNotifications(db, owner);
  assert.equal(control.feedback, "mute");
  assert.equal(control.read, true);
  assert.equal(control.body, "修改后的计划");
  await assert.rejects(updateNotice(db, "other", first.id, "resume"), /找不到/);
  assert.doesNotMatch(JSON.stringify(await updateNotice(db, owner, first.id, "resume")), /原计划/);
  await followGoals(db, at(6));
  assert.equal((await visibleNotifications(db, owner))[0].goalRevision, 2);
});
test("daily quota rotates across goals and identical ticks deduplicate", async () => {
  const owner = "fair";
  for (let i = 0; i < 7; i++) await remember(db, owner, { ...goal, key: "事项" + i, expected: i });
  for (let d = 1; d <= 3; d++) {
    await Promise.all([followGoals(db, at(d)), followGoals(db, at(d))]);
    assert.equal((await notices(owner)).filter((n) => Date.parse(n.createdAt) === at(d)).length, 3);
  }
  assert.equal(new Set((await notices(owner)).map((n) => n.topic)).size, 7);
  assert.equal((await visibleNotifications(db, owner)).length, 7);
});
test("address change and dependency loss remove existing notifications, independent notices remain", async () => {
  const owner = "blocked";
  await remember(db, owner, { key: "住址", value: "春风路12号", from: day(1), expected: 0 });
  await remember(db, owner, { ...goal, nextStep: "寄到春风路12号", expected: 1 });
  await remember(db, owner, { ...goal, key: "查件", depends: ["寄件"], expected: 2 });
  await followGoals(db, at(1));
  assert.equal((await visibleNotifications(db, owner)).length, 2);
  await db.put(owner, "notifications", {
    id: "task",
    title: "任务完成",
    read: false,
    body: "结果",
    createdAt: day(1),
  });
  await remember(db, owner, { key: "住址", value: "新城路3号", from: day(2), expected: 3 });
  assert.deepEqual(
    (await visibleNotifications(db, owner)).map((n) => n.id),
    ["task"],
  );
});
test("five consecutive misses stop only the current revision", () => {
  const history = Array.from({ length: 5 }, (_, i) => ({
    topic: "报告",
    id: String(i),
    createdAt: day(i + 1),
    read: false,
    feedback: "delivered" as const,
    goalRevision: 1,
  }));
  assert.equal(nextNotice(history, "报告", at(20), 1), false);
  assert.equal(nextNotice(history, "报告", at(20), 2), true);
  assert.equal(nextNotice(history, "报告", at(20) + 12 * 3600000, 2), false);
});

test("daily slots exclude distinct topics competing for the same last space", async () => {
  const owner = "slot";
  const attempts = await Promise.all(
    ["a", "b"].map((id) =>
      db.insertIfAbsent(owner, "notifications", { id, topic: id, followupSlot: "2025-01-01/2" }),
    ),
  );
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.ok(
    await db.insertIfAbsent("different-owner", "notifications", {
      id: "a",
      topic: "a",
      followupSlot: "2025-01-01/2",
    }),
  );
});
test("only the newest reminder is visible, dismissal never resurfaces earlier content", async () => {
  const owner = "dismiss";
  await remember(db, owner, { ...goal, expected: 0 });
  await followGoals(db, at(1));
  await followGoals(db, at(3));
  const current = await visibleNotifications(db, owner);
  assert.equal(current.length, 1);
  assert.equal(current[0].createdAt, day(3));
  await updateNotice(db, owner, current[0].id, "dismissed");
  assert.deepEqual(await visibleNotifications(db, owner), []);
  assert.equal((await notices(owner)).length, 2);
});
