import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { followGoals, visibleNotifications } from "../apps/server/src/followup.ts";
import { expenseSummary, remember, snapshot, usable } from "../apps/server/src/personal.ts";
import { incompatible, suggest } from "../apps/server/src/suggest.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const day = (n: number) => new Date(Date.UTC(2026, 0, n, 4)).toISOString();
async function seed(owner: string) {
  await remember(db, owner, { key: "通勤", value: "骑自行车", from: day(1), expected: 0 });
  await remember(db, owner, {
    key: "周末",
    value: "周末沿江出行",
    layer: "conclusion",
    depends: ["通勤"],
    from: day(1),
    expected: 1,
  });
  return remember(db, owner, {
    key: "集合",
    value: "联系小组确定集合点",
    nextStep: "预约东门集合场地",
    layer: "goal",
    due: day(2),
    depends: ["周末"],
    from: day(1),
    expected: 2,
  });
}
test("90 virtual days: backfilled injury propagates, expires, and cannot revive a replaced dependency", async () => {
  const owner = "longitudinal";
  const beforeChange = await seed(owner);
  const hint = await suggest(db, owner, { text: "健康：我的膝盖受伤了", from: day(10) });
  assert.deepEqual(hint.conflicts, ["通勤"]);
  assert.deepEqual(hint.affected.sort(), ["周末", "集合"]);
  assert.equal((await snapshot(db, owner)).revision, 3);
  await remember(db, owner, {
    key: "健康",
    value: "我的膝盖受伤了",
    from: day(10),
    until: day(40),
    suspends: hint.conflicts,
    expected: 3,
  });
  assert.equal(
    (await snapshot(db, owner, "default", day(20), beforeChange.known)).facts.filter(usable).length,
    3,
  );
  await remember(db, owner, { key: "通勤", value: "地铁", from: day(60), expected: 4 });
  for (let i = 1; i <= 90; i++) {
    const state = await snapshot(db, owner, "default", day(i));
    const injured = i >= 10 && i < 40;
    const invalid = injured || i >= 60;
    assert.equal(state.isSuspended("周末骑行"), injured, "day " + i);
    assert.equal(state.isSuspended("请预约东门集合场地"), invalid);
    assert.equal(
      state.facts.some((f) => f.key === "集合" && usable(f)),
      !invalid,
    );
    assert.equal(state.isSuspended("周末坐地铁"), false);
  }
  await followGoals(db, Date.parse(day(10)));
  assert.equal((await visibleNotifications(db, owner, Date.parse(day(10)))).length, 0);
  await followGoals(db, Date.parse(day(40)));
  assert.equal((await visibleNotifications(db, owner, Date.parse(day(40)))).length, 1);
});
test("confirmed suspensions guard delegated writes twice without preventing cancellation or manual edits", async () => {
  const owner = "delegation";
  await seed(owner);
  await remember(db, owner, { expected: 3, key: "健康", value: "腿受伤了", suspends: ["通勤"] });
  let calls = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      calls++;
      return "ok";
    },
  });
  const mail = (body: string) => ({
    kind: "email.send",
    data: {
      subject: "周末安排",
      body,
      to: ["test@example.com"],
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  });
  await db.put(owner, "tasks", { id: "run", status: "running", agentId: "default" });
  for (const body of [
    "计划明天骑车出发",
    "预约东门集合场地",
    "取消跑步，改为骑行",
    "取消跑步改为骑行",
    "取消跑步\n明天骑车",
  ]) {
    await assert.rejects(actions.propose(owner, mail(body), undefined, "run"), /已暂停/);
  }
  await assert.rejects(
    actions.propose(
      owner,
      { kind: "calendar.create", data: { title: "周末骑行", start: day(1), end: day(2) } },
      undefined,
      "run",
    ),
    /已暂停/,
  );
  await actions.propose(owner, mail("取消周末骑行"), undefined, "run");
  const manual = await actions.propose(owner, mail("计划骑车"));
  await db.put(owner, "actions", { ...manual, taskId: "run" });
  assert.equal((await actions.decide(owner, manual.id, manual.hash, "approve")).status, "failed");
  assert.equal(calls, 0);
  assert.equal((await snapshot(db, owner, "other")).isSuspended("骑车"), false);
  assert.equal((await snapshot(db, "different")).isSuspended("骑车"), false);
});
test("retroactive expense policy and goal next steps use effective date, not today's candidates", async () => {
  const owner = "policy";
  const earlier = await remember(db, owner, {
    key: "交通报销额度",
    value: "800",
    expected: 0,
    from: day(1),
  });
  await remember(db, owner, {
    key: "提交",
    value: "整理票据",
    layer: "goal",
    nextStep: "提交打车费报销",
    from: day(1),
    until: day(30),
    expected: 1,
  });
  const suggestion = await suggest(db, owner, { text: "规定：打车不能报销", from: day(10) });
  assert.deepEqual(suggestion.conflicts, ["提交"]);
  assert.deepEqual(
    (await suggest(db, owner, { text: "规定：打车不能报销", from: day(31) })).conflicts,
    [],
  );
  await remember(db, owner, { key: "交通报销额度", value: "500", expected: 2, from: day(10) });
  const old = await snapshot(db, owner, "default", day(15), earlier.known);
  const latest = await snapshot(db, owner, "default", day(15));
  assert.equal(expenseSummary(old.facts, old.at)?.available, 80000);
  assert.equal(expenseSummary(latest.facts, latest.at)?.available, 50000);
  for (const text of ["我爸腿受伤了", "如果膝盖受伤", "我已经康复了", "腿受伤了吗？"])
    assert.ok(!incompatible(text, "骑车"));
});
