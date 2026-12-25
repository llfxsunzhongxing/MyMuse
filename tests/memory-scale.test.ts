import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import { denseOrder, prepareTerms, rankLocal } from "../apps/server/src/memory-rank.ts";
import {
  personalProjection,
  remember,
  reviewMemory,
  snapshot,
} from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";

test("rare identifiers, normalized text and next steps survive topical noise", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "scale-test";
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    label: "发票打印设备已核对" + i,
    score: 0,
  }));
  const target = { label: "设备编号 AB-1234", score: 0 };
  rows.push(target);
  rankLocal("发票打印设备ＡＢ１２３４已核对", rows);
  assert.equal(rows.sort((a, b) => b.score - a.score)[0], target);
  await remember(db, owner, {
    key: "维修",
    value: "到店办理",
    nextStep: "携带AB-1234去临海店",
    expected: 0,
  });
  await remember(db, owner, { key: "其他", value: "AB1234", status: "disputed", expected: 1 });
  const hint = await suggest(db, owner, { text: "AB1234不能用了" });
  assert.deepEqual(hint.related, ["维修"]);
});
test("retired recipients cannot return via background, approval or a fresh delegated draft", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "mailbox-test",
    old = "old+plan@example.com",
    next = "next@example.com",
    key = "项目邮箱";
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => assert.fail("unexpected write"),
  });
  await db.put(owner, "tasks", { id: "task", agentId: "default", status: "running" });
  const draft = (to: string, extra = {}) => ({
    kind: "email.send",
    data: { to: [to], body: "确认", subject: "计划", ...extra },
  });
  await remember(db, owner, { key, value: old, expected: 0 });
  await remember(db, owner, { key: "采购备注", value: "发票抄送 " + old, expected: 1 });
  const pending = await actions.propose(owner, draft(old), undefined, "task");
  await remember(db, owner, { key, value: next, expected: 2 });
  assert.equal((await actions.decide(owner, pending.id, pending.hash, "approve")).status, "failed");
  for (const input of [
    draft(old.toUpperCase()),
    draft(next, { cc: [old] }),
    draft(next, { bcc: [old] }),
    {
      kind: "calendar.create",
      data: {
        title: "讨论",
        attendees: [old],
        start: "2030-03-10T12:00:00Z",
        end: "2030-03-10T13:00:00Z",
      },
    },
  ]) {
    await assert.rejects(actions.propose(owner, input, undefined, "task"), /失效地址/);
  }
  assert.ok(
    !(await suggest(db, owner, { text: "采购备注里的发票抄送" })).related.includes("采购备注"),
  );
  const { entries, isRetired } = await personalProjection(db, owner, "default");
  const context = await assembleRunContext({
    traceId: "test",
    memories: entries,
    isRetired,
    query: key,
    handoff: {
      lastProcessed: old,
      filesChanged: [],
      unfinished: [],
      openConclusions: [],
      updatedAt: new Date().toISOString(),
    },
  });
  assert.ok(!JSON.stringify(context).includes(old));
  assert.ok(JSON.stringify(context).includes(next));
  assert.equal(isRetired("prefix" + old), false);
  assert.equal((await snapshot(db, owner, "another")).isRetired(old), false);
  await reviewMemory(db, owner, { action: "incorrect", key, revision: 3, expected: 3 });
  await assert.rejects(actions.propose(owner, draft(next), undefined, "task"), /失效地址/);
  await reviewMemory(db, owner, {
    action: "restore",
    key,
    revision: 1,
    expected: 4,
    confirm: true,
  });
  assert.equal(
    (await actions.propose(owner, draft(old), undefined, "task")).status,
    "awaiting_review",
  );
  await assert.rejects(actions.propose(owner, draft(next), undefined, "task"), /失效地址/);
});

test("quoted lookups distinguish similar entities, ambiguity and withdrawal", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "quoted",
    phrase = "星海路东门周五上午面试";
  const lookup = () => suggest(db, owner, { text: "请查找「" + phrase + "」对应的那条记录" });
  await remember(db, owner, { key: "乙", value: "星海路西门周五上午面试", expected: 0 });
  assert.equal((await lookup()).literalStatus, "missing");
  await remember(db, owner, { key: "甲", value: phrase, expected: 1 });
  assert.deepEqual((await lookup()).related, ["甲"]);
  const opening = () => suggest(db, owner, { text: phrase + "……这段记录最后提到什么？" });
  assert.deepEqual((await opening()).related, ["甲"]);
  assert.deepEqual(
    (await suggest(db, owner, { text: phrase + "...那条笔记的后面写了什么?" })).related,
    ["甲"],
  );
  for (const prefix of ["删除", "请取消", "更新", "不要"]) {
    assert.equal(
      (await suggest(db, owner, { text: prefix + phrase + "……这段记录最后提到什么？" }))
        .literalStatus,
      undefined,
    );
  }
  await remember(db, owner, { key: "丙", value: phrase + "已确认", expected: 2 });
  assert.equal((await opening()).literalStatus, "ambiguous");
  const ambiguous = await lookup();
  assert.equal(ambiguous.literalStatus, "ambiguous");
  assert.deepEqual(ambiguous.related, []);
  assert.deepEqual(new Set(ambiguous.uncertain), new Set(["甲", "丙"]));
  await remember(db, owner, { key: "甲", value: phrase, status: "retracted", expected: 3 });
  assert.deepEqual((await lookup()).related, ["丙"]);
  assert.deepEqual((await opening()).related, ["丙"]);
  assert.equal(
    (await suggest(db, owner, { text: "查找并取消「" + phrase + "」" })).literalStatus,
    undefined,
  );
});

test("packed postings match streaming ranking across growth, singletons, aliases and identifier bonuses", () => {
  const rows = Array.from({ length: 513 }, (_, i) => ({
    label: "发货地点 电子邮件地址 a@b.cn AB-1234 XY-5678 " + i,
    score: i % 3,
  }));
  rows[0].label += " 芫荽";
  rows[1].label += " 芫荽";
  rows[512].label += " 公共汽车";
  const index = prepareTerms(rows);
  assert(index);
  for (const query of [
    "香菜 公交",
    "AB1234 XY5678 电邮",
    "未匹配",
    "收货地址 123",
    "邮箱 1",
    "XY5678 511 香菜",
  ]) {
    const baseline = structuredClone(rows),
      fast = structuredClone(rows);
    rankLocal(query, baseline);
    rankLocal(query, fast, index);
    for (const [i, { score }] of fast.entries())
      assert(Math.abs(score - baseline[i].score) < 1e-12);
  }
});

test("dense heap preserves original tie order, cutoff and deep duplicates", () => {
  for (const n of [0, 1, 2, 3, 8, 9, 101, 1024, 20001]) {
    const scores = Array.from({ length: n }, (_, i) => (((i * 17) % 21) - 10) / 10);
    const reference = scores
      .map((_, i) => i)
      .filter((i) => scores[i] >= 0.3)
      .sort((a, b) => scores[b] - scores[a]);
    assert.deepEqual([...denseOrder(scores)], reference);
  }
});
