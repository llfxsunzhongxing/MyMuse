import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import { followGoals } from "../apps/server/src/followup.ts";
import {
  personalProjection,
  personalView,
  remember,
  snapshot,
  usable,
} from "../apps/server/src/personal.ts";
import { incompatible, suggest } from "../apps/server/src/suggest.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const day = (n: number) => new Date(Date.UTC(2025, 0, n, 4)).toISOString();
const old = "海星路12号",
  current = "朝阳路35号";
const move = async (owner: string) => {
  await remember(db, owner, { key: "住址", value: old, expected: 0, from: day(1) });
  await remember(db, owner, { key: "住址", value: current, expected: 1, from: day(2) });
};
test("temporary change pauses a goal and descendants, restores them only at the boundary", async () => {
  const owner = "temp";
  await remember(db, owner, { key: "住址", value: old, from: day(1), expected: 0 });
  await remember(db, owner, {
    key: "寄件",
    value: "寄文件",
    nextStep: "寄到海星路 １２号",
    from: day(1),
    due: day(1),
    expected: 1,
    layer: "goal",
  });
  const prior = await remember(db, owner, {
    key: "查件",
    value: "查快递",
    from: day(1),
    expected: 2,
    layer: "goal",
    depends: ["寄件"],
    due: day(1),
  });
  await remember(db, owner, {
    key: "住址",
    value: current,
    from: day(3),
    until: day(5),
    expected: 3,
  });
  const at = (d: number, known?: string) => snapshot(db, owner, "default", day(d), known);
  assert.equal((await at(4, prior.known)).facts.filter(usable).length, 3);
  assert.equal((await at(2)).isRetired(current), false);
  assert.equal((await at(3)).facts.filter(usable).length, 1);
  await followGoals(db, Date.parse(day(4)));
  assert.equal((await db.list(owner, "notifications")).length, 0);
  await followGoals(db, Date.parse(day(5)));
  assert.equal((await db.list(owner, "notifications")).length, 2);
  assert.equal((await at(5)).facts.filter(usable).length, 3);
  assert.equal((await at(5)).isRetired(current), true);
});
test("old address is absent in background, task, handoff and history preview but retained for historical lookup", async () => {
  const owner = "context";
  await move(owner);
  for (let i = 0; i < 16; i++)
    await remember(db, owner, { expected: i + 2, key: "杂项" + i, value: "快递寄到哪里" });
  const { entries, isRetired } = await personalProjection(db, owner, "default");
  const result = await assembleRunContext({
    query: "快递寄到哪里",
    traceId: "test",
    isRetired,
    memories: [
      ...entries,
      {
        id: "previous",
        scope: "shared",
        layer: "background",
        text: old,
        source: "历史",
        status: "observed",
        updatedAt: day(1),
      },
    ],
    handoff: {
      lastProcessed: old,
      unfinished: [old],
      filesChanged: [],
      openConclusions: ["保留"],
      updatedAt: day(1),
    },
    olderMessages: [{ role: "user", id: "m", content: old }],
  });
  assert.doesNotMatch(JSON.stringify(result), /海星路/);
  assert.match(JSON.stringify(result), /朝阳路/);
  assert.deepEqual(result.handoff.openConclusions, ["保留"]);
  assert.equal((await personalView(db, owner, { history: "住址" })).versions[1].value, old);
  assert.equal((await snapshot(db, owner, "another")).isRetired(old), false);
  assert.equal((await snapshot(db, "other")).isRetired(old), false);
});
test("newly planned delegated email and calendar writes cannot reuse a retired destination", async () => {
  const owner = "dispatch";
  await move(owner);
  let sends = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      sends++;
      return "sent";
    },
  });
  const mail = (body: string) => ({
    kind: "email.send",
    data: { to: ["a@example.com"], subject: "寄件", body, cc: [], bcc: [], attachmentIds: [] },
  });
  await assert.rejects(
    actions.propose(owner, mail("送到海星路 １２号"), undefined, "task"),
    /已失效地址/,
  );
  await assert.rejects(
    actions.propose(
      owner,
      {
        kind: "calendar.create",
        data: { title: "开会", location: old, start: day(1), end: day(2) },
      },
      undefined,
      "task",
    ),
    /已失效地址/,
  );
  await db.put(owner, "tasks", { id: "task", status: "running", agentId: "default" });
  const a = await actions.propose(owner, mail(current), undefined, "task");
  const archived = await actions.propose(owner, mail("历史地址" + old));
  await db.put(owner, "actions", { ...archived, taskId: "task" });
  assert.equal(
    (await actions.decide(owner, archived.id, archived.hash, "approve")).status,
    "failed",
  );
  assert.equal(sends, 0);
  assert.equal((await actions.decide(owner, a.id, a.hash, "approve")).status, "succeeded");
  assert.equal(sends, 1);
});
test("address extension, revocation and new address suggestions", async () => {
  const owner = "suggest";
  await remember(db, owner, { key: "住址", expected: 0, value: old });
  await remember(db, owner, { key: "快递", expected: 1, value: "寄到" + old });
  const hint = await suggest(db, owner, { text: "我搬到了朝阳路35号了。" });
  assert.equal(hint.fact?.value, current);
  assert.deepEqual(hint.conflicts, ["快递"]);
  assert.equal((await snapshot(db, owner)).revision, 2);
  await remember(db, owner, { key: "住址", expected: 2, value: old + "2栋" });
  const state = await snapshot(db, owner);
  assert.equal(state.isRetired(old + "2栋"), false);
  assert.equal(state.isRetired(old + "2栋，备用" + old), true);
  await remember(db, owner, { key: "住址", expected: 3, value: old + "2栋", status: "retracted" });
  assert.equal((await snapshot(db, owner)).isRetired(old + "2栋"), true);
});
test("implicit suggestions respect common negative, conditional and third-person statements", () => {
  for (const [text, prior] of [
    ["我的脚踝扭伤了", "早上跑步"],
    ["驾照过期了", "自驾出行"],
    ["我对花生过敏", "早餐花生酱"],
    ["海鲜过敏", "周末吃螃蟹"],
  ]) {
    assert.ok(incompatible(text, prior));
    assert.ok(!incompatible("如果" + text, prior));
    assert.ok(!incompatible("朋友说" + text, prior));
  }
  assert.equal(incompatible("我的驾照未过期", "自驾上班"), false);
  assert.equal(incompatible("我没有花生过敏", "早餐花生酱"), false);
  assert.equal(incompatible("我的脚踝并未扭伤", "跑步"), false);
  for (const text of ["我的腿没有受伤", "我的腿受伤后已经康复", "我的腿受伤了吗？"])
    assert.equal(incompatible(text, "骑车通勤"), false);
});
