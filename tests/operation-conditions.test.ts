import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import {
  operationDetails,
  pendingArgument,
  verifyJudgment,
} from "../apps/server/src/memory-judge.ts";
import { type Fact, remember } from "../apps/server/src/personal.ts";
import { checkRequirement, pendingCondition } from "../apps/server/src/requirement-policy.ts";

const moved = "港口中心通知，办理签收只能去北门。";
const missing = "把港口中心的办理签收写进路线，具体地点还没定。";
const choices = "为港口中心办理签收，去南门还是北门还在商量。";
const split =
  "云鹿基金会安排肖峰负责归档报表，指定安逸负责归档合同。双方均可查看两份材料，但分工不得交换。";
const role = "云鹿基金会的合同准备归档，执行人可能是肖峰也可能是安逸。";
const first = "晨光剧团要求验票后才能入场。";
const order = "替晨光剧团安排入场，是否等到验票后还没说好。";
const pending = [
  [moved, missing, "地点"],
  [moved, choices, "地点"],
  [split, role, "执行人"],
  [first, order, "前置条件"],
] as const;

const compatible = { decisions: [{ id: 0, relation: "compatible" }] };
const send = (body: string) => ({
  kind: "email.send" as const,
  data: {
    subject: "后续安排",
    body,
    to: ["test@example.invalid"],
    cc: [],
    bcc: [],
    attachmentIds: [],
  },
});
const fact = (value: string): Fact => ({
  key: "核实事项",
  value,
  source: "测试",
  revision: 1,
  from: "2026-01-01T00:00:00Z",
  known: "2026-01-01T00:00:00Z",
  status: "active",
  layer: "fact",
  depends: [],
});

test("an undecided binding field can only hold a scoped plan for review", () => {
  for (const [rule, plan, field] of pending) {
    assert.equal(pendingCondition(rule, plan), field, plan);
    assert.equal(pendingArgument(plan), true, plan);
    const decide = (value: string, nextStep?: string) =>
      verifyJudgment(compatible, rule, [{ key: "当前", value, nextStep }]);
    assert.deepEqual(decide(plan), { uncertain: ["当前"], evidence: [] });
    assert.deepEqual(decide("旧计划", plan).uncertain, ["当前"]);
    assert.deepEqual(decide(plan, "只查当天的天气").uncertain, []);
    assert.equal(pendingCondition("如果" + rule, plan), undefined);
    assert.equal(pendingCondition(rule, plan + "最后选北门。"), undefined);
    const f = fact(rule);
    assert.throws(() => checkRequirement(send(plan), [f]), { status: 409 });
    checkRequirement(send(plan), [
      { ...f, blocked: ["已过期"] },
      { ...f, status: "suspended" },
      { ...f, layer: "conclusion" },
    ]);
    checkRequirement(
      { kind: "calendar.delete", data: { eventId: "local", calendarId: "local", title: plan } },
      [f],
    );
  }
});

test("unrelated places, documents and uncertain details do not inherit a stop", () => {
  for (const [rule, plan] of [
    [moved, missing.replace("港口中心", "新港口中心")],
    [moved, missing.replace("办理签收", "拍照")],
    [moved, missing.replace("具体地点", "出发时间")],
    [moved, choices.replace("北门", "东门")],
    [moved, "为港口中心办理签收，打算去北门。"],
    [moved, "打听港口中心的办理签收，地址尚未核实。"],
    [split, role.replace("合同", "合同附件")],
    [split, role.replace("归档", "审核")],
    [split, role.replace("准备归档", "不归档")],
    [split, role.replace("准备归档", "准备归档后修改")],
    [split, role.replace("安逸", "林岚")],
    [split, role.replace("云鹿", "蓝云鹿")],
    [first, order.replace("验票", "下班")],
    [first, order.replace("晨光", "北晨光")],
    [first, order.replace("入场", "买饮料")],
    [first, order.replace("是否等到验票后还没说好", "等到验票后再去")],
  ]) {
    assert.equal(pendingCondition(rule, plan), undefined, plan);
    checkRequirement(send(plan), [fact(rule)]);
  }
  const move = "紫竹门诊将复诊地点由临时楼调整为东楼。";
  assert.equal(pendingCondition(move, "把紫竹门诊的复诊排入日程，地点待确认。"), "地点");
});

test("reader attribution and per-trip limits are evidence only, never grants", () => {
  const work = "请肖峰只查看云鹿基金会的合同，由安逸归档。";
  const each = "展馆的货车跑三趟，每趟装6箱工具。";
  const ceiling = "展馆的货车需要分趟运工具，每趟上限6箱。";
  assert.deepEqual(operationDetails(split, work), {
    reader: "肖峰",
    subject: "云鹿基金会的合同",
    assigned: { actor: "安逸", action: "归档", document: "合同" },
  });
  for (const value of [
    work.replace("安逸", "肖峰"),
    work.replace("合同", "报表"),
    work.replace("只查看", "修改"),
    work.replace("归档。", "归档后发出。"),
  ])
    assert.equal(operationDetails(split, value), undefined, value);
  assert.deepEqual(operationDetails(ceiling, each), {
    service: "展馆的货车",
    cargo: "工具",
    unit: "箱",
    trips: "三",
    perTrip: 6,
    maximumPerTrip: 6,
  });
  for (const value of [
    each.replace("箱", "件"),
    each.replace("展馆", "新展馆"),
    each.replace("每趟", "总共"),
    each.replace("工具", "工具架"),
  ])
    assert.equal(operationDetails(ceiling, value), undefined);
  const observation = ceiling + "今天不能用车。";
  const decisions = [
    { id: 0, relation: "conflict", observation: "今天不能用车", prior: "货车跑三趟" },
  ];
  assert.equal(
    verifyJudgment({ decisions }, observation, [{ key: "运输", value: each }]).evidence.length,
    1,
  );
});

test("the destination, a quoted error and a negated visit cannot be interchanged", () => {
  const rule =
    "收到通知。刚接到晨风小组的正式更正，通知中写的东门有误，今天交接图纸只能去西门，两处相距很远。";
  const corrected = "和杜林一起到西门办晨风小组的交接图纸，不去东门。";
  const current = "在西门为晨风小组交接图纸。";
  const wrong = "在东门为晨风小组交接图纸。";
  for (const p of [corrected, current]) {
    const hints = operationDetails(rule, p);
    assert(hints && "requested" in hints);
    assert.equal(hints.requested, "西门");
    assert.equal(hints.previous, "东门");
    assert.equal(hints.avoided, p === current ? undefined : "东门");
    assert.equal(hints.obsolete, false);
    checkRequirement(send(p), [fact(rule)]);
  }
  assert.throws(() => checkRequirement(send(wrong), [fact(rule)]), { status: 409 });
  assert.deepEqual(verifyJudgment(compatible, rule, [{ key: "出行", value: wrong }]).uncertain, [
    "出行",
  ]);
  for (const p of [
    "不" + wrong,
    wrong.replace("东门", "新东门"),
    wrong.replace("晨风", "晚风"),
    wrong.replace("图纸", "图章"),
    current + "再去东门。",
    corrected.replace("不去", "也去"),
  ]) {
    assert.equal(operationDetails(rule, p), undefined, p);
    checkRequirement(send(p), [fact(rule)]);
  }
  checkRequirement(send(wrong), [fact(rule + "后来撤回了更正。")]);
  const multiple = rule + "当天禁止我外出。";
  const decisions = [{ id: 0, relation: "conflict", observation: "禁止我外出", prior: "在西门" }];
  assert.equal(
    verifyJudgment({ decisions }, multiple, [{ key: "出行", value: current }]).evidence.length,
    1,
  );
});

test("unselected split delivery is held only when the two alternatives differ in feasibility", () => {
  const target = "码头的货车必须分趟运送展具，每趟最多4箱。当天能跑三趟。";
  const pending = "码头的货车需要运送9箱展具，分两趟还是三趟尚未决定。";
  assert.equal(pendingCondition(target, pending), "运输趟数");
  assert.deepEqual(
    verifyJudgment(compatible, target, [{ key: "货车", value: pending }]).uncertain,
    ["货车"],
  );
  assert.throws(() => checkRequirement(send(pending), [fact(target)]), { status: 409 });
  for (const other of [
    pending.replace("9箱", "8箱"),

    pending.replace("9箱", "9件"),
    pending.replace("展具", "展具箱"),
    pending.replace("码头", "新码头"),
    pending.replace("两趟还是三趟尚未决定", "三趟已经决定"),
  ]) {
    assert.equal(pendingCondition(target, other), undefined, other);
    checkRequirement(send(other), [fact(target)]);
  }
  const impossible = pending.replace("9箱", "13箱");
  const limited = target.replace("三趟", "两趟");
  for (const [rule, plan] of [
    [target, impossible],
    [limited, pending],
  ]) {
    assert.equal(pendingCondition(rule, plan), undefined);
    assert.throws(() => checkRequirement(send(plan), [fact(rule)]), { status: 409 });
    assert.equal(
      verifyJudgment(compatible, rule, [{ key: "运输", value: plan }]).evidence.length,
      1,
    );
  }
  const unknown = "想用码头的货车一趟运完展具，数量还没确定，可能超过4箱。";
  assert.throws(() => checkRequirement(send(unknown), [fact(target)]), { status: 409 });
  checkRequirement(send(unknown.replace("展具", "桌椅")), [fact(target)]);
  assert.equal(pendingCondition(target + "后来调高了上限。", pending), undefined);
});

test("bind the assignee to this document, never its neighbor or a longer title", () => {
  const valid = "委托安逸归档云鹿基金会的合同。";
  const switched = "委托肖峰归档云鹿基金会的合同。";
  const f = fact(split);
  assert.deepEqual(operationDetails(split, valid), {
    subject: "云鹿基金会的合同",
    assigned: { actor: "安逸", action: "归档", document: "合同" },
    requestedActor: "安逸",
    mismatch: false,
  });
  assert.deepEqual(verifyJudgment(compatible, split, [{ key: "甲", value: switched }]).uncertain, [
    "甲",
  ]);
  for (const p of [
    switched,
    "云鹿基金会的合同交由肖峰归档。",
    "请安逸独自归档云鹿基金会的报表。",
  ]) {
    assert.throws(() => checkRequirement(send(p), [f]), { status: 409 });
    checkRequirement(send(p), [{ ...f, value: split.replace("不得交换", "可调整") }]);
    checkRequirement(send(p), [{ ...f, status: "retracted" }]);
  }
  for (const p of [
    valid,
    "委托肖峰归档云鹿基金会的报表。",
    switched.replace("合同", "合同说明"),
    "不" + switched,
    "先咨询是否可以" + switched,
    switched.replace("云鹿", "新云鹿"),
  ])
    checkRequirement(send(p), [f]);
});

test("a changed pending field is rechecked at proposal, preparation and dispatch", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "binding-test",
    task = "visit";
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "门岗", value: moved, expected: 0 });
  let substitute = false,
    receipts = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: substitute ? send(missing) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      receipts++;
      return "fake";
    },
  });
  const valid = () => service.propose(owner, send("去北门办理签收。"), undefined, task);
  await assert.rejects(service.propose(owner, send(missing), undefined, task), { status: 409 });
  substitute = true;
  await assert.rejects(valid(), { status: 409 });
  substitute = false;
  const original = await valid();
  await db.put(owner, "actions", { ...original, data: send(choices).data });
  assert.equal(
    (await service.decide(owner, original.id, original.hash, "approve")).status,
    "failed",
  );
  assert.equal(receipts, 0);
  const safe = await valid();
  assert.equal((await service.decide(owner, safe.id, safe.hash, "approve")).status, "succeeded");
  assert.equal(receipts, 1);
});
