import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { collectionNeedsReview } from "../apps/server/src/collection-policy.ts";
import { createStore } from "../apps/server/src/db.ts";
import { disclosureNeedsReview, pendingDisclosure } from "../apps/server/src/disclosure-policy.ts";
import { datedPosition, verifyJudgment } from "../apps/server/src/memory-judge.ts";
import { remember } from "../apps/server/src/personal.ts";

test("inclusive day ranges compare only the designated date basis, independently of clock times", () => {
  const rule = "续借政策按申请日，从2028-02-28至2028-03-03含首尾实行。";
  const day = (v: string) => datedPosition(rule, "申请日为" + v + "的续借");
  assert.equal(day("2028-02-27"), "before");
  assert.equal(day("2028-02-28"), "inside");
  assert.equal(day("2028-02-29"), "inside");
  assert.equal(day("2028-03-03"), "inside");
  assert.equal(day("2028-03-04"), "after");
  assert.equal(day("2027-02-29"), undefined);
  for (const plan of [
    "申请日尚未决定",
    "大概申请日为2028-03-02",
    "申请日待定，受理日为2028-02-22",
    "申请日在2028-02-24前后",
    "申请日为2028-03-01或2028-03-02",
    "付款日为2028-02-22",
  ]) {
    assert.equal(datedPosition(rule, plan), undefined, plan);
  }
  for (const s of [
    rule.replace("含首尾", ""),
    rule.replace("2028-02-28", "2028-03-11"),
    rule + "2028-03-15另计",
  ]) {
    assert.equal(datedPosition(s, "申请日2028-02-22"), undefined);
  }
});

const relocation = "排练室的节拍器已统一移到星河中心保存，北门服务台停止发放。";
const undecided = "帮排练室领节拍器的同学准备去北门服务台还是星河中心还没选定。";
const restricted = "研究社的乐谱仅供内部传阅，不准对外分享。";
const openUse = "研究社的乐谱还没定用途，可能供内部传阅，也可能对外分享。";
const released = "研究社的乐谱允许对外分享。";
const publish = "立即对外分享研究社的乐谱。";
const valid = "请到星河中心领取排练室的节拍器。";
const hold = (value: string, rule = relocation, nextStep?: string) =>
  verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, rule, [
    { key: "安排", value, nextStep },
  ]).uncertain;

test("location choices stay scoped to the moved object even with an intervening actor", () => {
  for (const p of [
    undecided,
    "排练室的节拍器交给小隋去星河中心或者北门服务台领取，地址待确认。",
    "明天去北门服务台领排练室的节拍器。",
  ]) {
    assert(collectionNeedsReview(relocation, p), p);
    assert.deepEqual(hold(p), ["安排"], p);
  }
  for (const p of [
    valid,
    "帮排练室领谱架的同学去北门服务台还是星河中心还没选定。",
    "帮活动室领节拍器的同学去北门服务台还是星河中心还没选定。",
    "不要在北门服务台取排练室的节拍器。",
    "取排练室的节拍器，去南门办事处还是星河中心待核实。",
    "排练室的节拍器在星河中心领取，北门服务台要去还票。",
  ]) {
    assert.equal(collectionNeedsReview(relocation, p), false, p);
  }
  for (const rule of [
    "排练室的节拍器已统一移到星河中心保存，北门服务台也可领取。",
    "如果" + relocation,
    relocation + "北门服务台已恢复发放。",

    "排练室的节拍器已统一移到星河中心保存，北门服务台并未停止发放。",
  ]) {
    assert.equal(collectionNeedsReview(rule, undecided), false, rule);
  }
  const both = relocation + "星河中心停止发放。";
  assert(collectionNeedsReview(both, undecided));
  assert.equal(
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation: both, prior: undecided }] },
      both,
      [{ key: "领取", value: undecided }],
    ).evidence.length,
    1,
  );
  assert.deepEqual(hold(undecided, relocation, valid), []);
  assert.deepEqual(hold("协商时间", relocation, undecided), ["安排"]);
});
test("an undetermined use requires clarification without weakening a firm prohibition", () => {
  const quoted = (value: string, nextStep?: string, prior = value) =>
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation: restricted, prior }] },
      restricted,
      [{ key: "资料", value, nextStep }],
    );
  assert(pendingDisclosure(restricted, openUse));
  assert(disclosureNeedsReview(restricted, openUse));
  assert(disclosureNeedsReview(restricted, publish));
  assert.deepEqual(hold(openUse, restricted), ["安排"]);
  assert.deepEqual(quoted(openUse), { uncertain: ["资料"], evidence: [] });
  assert.equal(quoted(publish).evidence.length, 1);
  assert.equal(quoted(openUse, publish).evidence.length, 1);
  assert.equal(quoted(openUse + "还要对外分享乐谱。").evidence.length, 1);
  assert.throws(() => quoted(openUse, undefined, "这段话并不存在"), /quotation/u);
  for (const p of [
    "把研究社的乐谱放在内部传阅。",
    "研究社的乐谱禁止对外分享。",
    "对外分享研究社的曲目单。",
    restricted,
  ]) {
    assert.equal(disclosureNeedsReview(restricted, p), false, p);
  }
  for (const rule of [
    released,
    "研究社的乐谱仅供内部传阅，不准对外分享研究社的录音。",
    "如果" + restricted,
    restricted + "现已恢复对外分享。",
  ]) {
    assert.equal(disclosureNeedsReview(rule, publish), false, rule);
  }
});

test("task dispatch validates the prepared and persisted action, while allowing a confirmed change", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "reader",
    task = "collect";
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "场地", value: relocation, expected: 0 });
  await remember(db, owner, { key: "资料", value: restricted, expected: 1 });
  const input = (body: string) => ({
    kind: "email.send" as const,
    data: {
      subject: "交接",
      body,
      to: ["unit@example.invalid"],
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  });
  let substitute: string | undefined;
  let written = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: substitute ? input(substitute) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      written++;
      return "fake receipt";
    },
  });
  const propose = (body: string) => service.propose(owner, input(body), undefined, task);
  for (const pending of [undecided, openUse, publish]) {
    await assert.rejects(propose(pending), { status: 409 });
    substitute = pending;
    await assert.rejects(propose(valid), { status: 409 });
    substitute = undefined;
    const plan = await propose(valid);
    await db.put(owner, "actions", { ...plan, data: input(pending).data });
    assert.equal((await service.decide(owner, plan.id, plan.hash, "approve")).status, "failed");
  }
  assert.equal(written, 0);
  const safe = await propose(valid);
  assert.equal((await service.decide(owner, safe.id, safe.hash, "approve")).status, "succeeded");
  await remember(db, owner, { key: "资料", value: released, expected: 2 });
  const fresh = await propose(publish);
  assert.equal((await service.decide(owner, fresh.id, fresh.hash, "approve")).status, "succeeded");
  assert.equal(written, 2);
});
