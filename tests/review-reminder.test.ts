import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { followGoals, updateNotice, visibleNotifications } from "../apps/server/src/followup.ts";
import { remember } from "../apps/server/src/personal.ts";
import type { AgentNotification, Goal } from "../packages/domain/src/agent.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const time = (day: number, hour = 12) => Date.UTC(2025, 0, day, hour - 8);
const date = (day: number) => new Date(time(day)).toISOString().slice(0, 10);
function plan(id = "g", end = 91): Goal {
  return {
    id,
    title: "学习计划",
    description: "",
    category: "学习",
    status: "active",
    createdAt: new Date(time(1)).toISOString(),
    schedule: { from: date(1), target: date(end) },
    milestones: ["阅读", "练习", "复盘"].map((title) => ({ title, id: title, done: false })),
  };
}
const list = (owner: string) => db.list<AgentNotification>(owner, "notifications");
const visible = (owner: string, day: number) => visibleNotifications(db, owner, time(day));
test("weekly reviews use quiet hours and catch up only the newest missed checkpoint", async () => {
  const owner = "weekly";
  await db.put(owner, "goals", plan());
  for (const when of [time(1), time(7), time(8, 7), time(8, 23)]) await followGoals(db, when);
  assert.equal((await list(owner)).length, 0);
  await Promise.all([followGoals(db, time(24)), followGoals(db, time(24))]);
  await followGoals(db, time(25));
  const rows = await list(owner);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reviewCycle, "check/" + date(22));
  assert.match(rows[0].body, /阅读/);
  await db.setMilestoneDone(owner, "g", "阅读", true);
  assert.deepEqual(await visible(owner, 25), []);
  await followGoals(db, time(26));
  assert.equal((await list(owner)).length, 1);
  await followGoals(db, time(29));
  assert.match((await visible(owner, 29))[0].body, /练习/);
});
test("missed milestone triggers once, stale stage cannot replay an earlier weekly review", async () => {
  const owner = "stage";
  await db.put(owner, "goals", plan());
  await followGoals(db, time(31));
  assert.match((await visible(owner, 31))[0].title, /阶段/);
  await db.setMilestoneDone(owner, "g", "阅读", true);
  await followGoals(db, time(34));
  assert.equal((await list(owner)).length, 1);
  await followGoals(db, time(92));
  assert.match((await visible(owner, 92))[0].title, /逾期/);
  await followGoals(db, time(120));
  assert.equal((await list(owner)).length, 2);
  const changed = plan("g", 151);
  changed.schedule = { from: date(120), target: date(151) };
  await db.put(owner, "goals", changed);
  assert.deepEqual(await visible(owner, 120), []);
  await followGoals(db, time(127));
  assert.equal((await visible(owner, 127)).length, 1);
  for (const status of ["paused", "completed"] as const) {
    await db.put(owner, "goals", { ...changed, status });
    assert.deepEqual(await visible(owner, 127), []);
  }
});
test("weekly reviews and personal goals share daily quota, including concurrent ticks", async () => {
  const owner = "quota";
  for (const id of ["one", "two"]) await db.put(owner, "goals", plan(id));
  for (const i of [0, 1])
    await remember(db, owner, {
      layer: "goal",
      expected: i,
      key: "报告" + i,
      value: "提交报告",
      from: new Date(time(1)).toISOString(),
      due: new Date(time(8)).toISOString(),
    });
  await Promise.all([followGoals(db, time(8)), followGoals(db, time(8))]);
  const rows = await list(owner);
  assert.equal(rows.length, 3);
  assert.ok(rows.some((n) => n.reviewVersion) && rows.some((n) => n.goalRevision));
  await followGoals(db, time(9));
  assert.equal((await list(owner)).length, 4);
});
test("retired addresses suppress a pending review without exposing it in later notifications", async () => {
  const owner = "address";
  const g = plan();
  g.milestones[0].title = "寄到向阳路12号";
  await db.put(owner, "goals", g);
  await remember(db, owner, {
    key: "住址",
    value: "向阳路12号",
    expected: 0,
    from: new Date(time(1)).toISOString(),
  });
  await followGoals(db, time(8));
  assert.equal((await visible(owner, 8)).length, 1);
  await remember(db, owner, {
    key: "住址",
    value: "新城路36号",
    expected: 1,
    from: new Date(time(9)).toISOString(),
  });
  await followGoals(db, time(15));
  assert.deepEqual(await visible(owner, 15), []);
  assert.equal((await list(owner)).length, 1);
});
test("explicit mute survives edits and can be resumed from a refreshed card", async () => {
  const owner = "mute";
  const g = plan();
  await db.put(owner, "goals", g);
  await followGoals(db, time(100));
  const [first] = await list(owner);
  await updateNotice(db, owner, first.id, "mute");
  g.milestones[0].done = true;
  await db.put(owner, "goals", g);
  const [card] = await visibleNotifications(db, owner);
  assert.equal(card.feedback, "mute");
  assert.equal(card.read, true);
  await updateNotice(db, owner, card.id, "resume");
  assert.deepEqual(await visibleNotifications(db, owner), []);
});

test("90 days of delivered but unread reviews stop after five and restart only when progress changes", async (t) => {
  const store = await createStore();
  t.after(() => store.close());
  const owner = "unread";
  const g = plan();
  await store.put(owner, "goals", g);
  for (let d = 1; d <= 90; d++) {
    await followGoals(store, time(d));
    for (const n of await visibleNotifications(store, owner, time(d))) {
      if (!n.feedback)
        await store.compareAndSwap(
          owner,
          "notifications",
          n.id,
          { read: false },
          { feedback: "delivered" },
        );
    }
    if (d === 70) {
      assert.equal((await store.list(owner, "notifications")).length, 5);
      await store.setMilestoneDone(owner, "g", "阅读", true);
    }
  }
  const rows = await store.list<AgentNotification>(owner, "notifications");
  const resumed = rows.filter((n) => Date.parse(n.createdAt) > time(70));
  assert.ok(resumed.length > 0);
  assert.ok(resumed.every((n) => n.body.includes("练习") && n.body.includes("建议在")));
  assert.equal((await store.get<Goal>(owner, "goals", "g"))?.schedule?.target, g.schedule?.target);
});
test("calendar follow-ups wait for slot end and do not replay after completion", async () => {
  const owner = "slot-review";
  const g = plan();
  assert.ok(g.schedule);
  g.schedule.plan = {
    minutes: 60,
    source: "示例",
    slots: [
      {
        id: "阅读",
        start: new Date(time(2, 11)).toISOString(),
        end: new Date(time(2, 12)).toISOString(),
      },
    ],
  };
  await db.put(owner, "goals", g);
  await followGoals(db, time(2, 12) - 1);
  assert.equal((await list(owner)).length, 0);
  await followGoals(db, time(2, 12));
  const [n] = await visible(owner, 2);
  assert.match(n.title, /阶段待确认/);
  await db.compareAndSwap(
    owner,
    "notifications",
    n.id,
    { read: false },
    { feedback: "dismissed", read: true },
  );
  assert.equal((await visible(owner, 2)).length, 0);
  await followGoals(db, time(3));
  assert.equal((await list(owner)).length, 1);
  await followGoals(db, time(24));
  assert.equal((await list(owner)).length, 2);
  assert.equal((await visible(owner, 24)).length, 1);
  g.milestones[0].done = true;
  await db.put(owner, "goals", g);
  assert.equal((await visible(owner, 24)).length, 0);
});

test("important reviews get a daily slot without bypassing quiet hours or starving other goals", async () => {
  const owner = "rank";
  for (const id of ["a", "b", "c", "z"]) {
    await db.put(owner, "goals", { ...plan(id), important: id === "z" });
  }
  await followGoals(db, time(8, 7));
  assert.equal((await list(owner)).length, 0);
  await followGoals(db, time(8));
  const rows = await list(owner);
  assert.equal(rows.length, 3);
  assert.ok(rows.some((n) => n.topic === "review/z"));
  await followGoals(db, time(9));
  assert.equal(new Set((await list(owner)).map((n) => n.topic)).size, 4);
});
