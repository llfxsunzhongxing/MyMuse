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
import {
  checkRequirement,
  pendingCondition,
  tripComparison,
} from "../apps/server/src/requirement-policy.ts";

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
  const obsolete = verifyJudgment(compatible, rule, [{ key: "出行", value: wrong }]);
  assert.deepEqual(obsolete.evidence, [{ key: "出行", observation: rule, prior: wrong }]);
  assert.deepEqual(obsolete.uncertain, []);
  // A less explicit correction still needs review, even if the model says yes.
  const tentative = rule.replace("正式更正", "通知");
  assert.deepEqual(
    verifyJudgment(compatible, tentative, [{ key: "出行", value: wrong }]).uncertain,
    ["出行"],
  );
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

test("a verified correction can contradict a tentative verdict only for the bound visit", () => {
  const correction = "刚收到美术馆的正式更正，原通知中标注的北廊有误，今天领取展卡只能去南厅。";
  const old = "到北廊替美术馆领取展卡。";
  const verdict = (relation: string, text: string, value: string, nextStep?: string) =>
    verifyJudgment({ decisions: [{ id: 0, relation }] }, text, [{ key: "领取", value, nextStep }]);
  for (const relation of ["compatible", "uncertain"]) {
    const v = verdict(relation, correction, old);
    assert.equal(v.evidence.length, 1);
    assert.deepEqual(v.uncertain, []);
    assert(correction.includes(v.evidence[0].observation));
    assert(old.includes(v.evidence[0].prior));
    assert.match(v.evidence[0].observation, /北廊有误.*南厅/u);
  }
  for (const text of [
    correction + "但后来又允许北廊。",
    "未经确认。" + correction,
    "该通告是练习用的。" + correction,
    correction.replace("今天", "明天"),
    correction + "更正已撤销。",
    "如果" + correction,
  ]) {
    assert.equal(verdict("uncertain", text, old).evidence.length, 0, text);
  }
  for (const value of [
    old.replace("北廊", "南厅"),
    old.replace("领取", "寄出"),
    old.replace("美术馆", "新美术馆"),
    "不要" + old,
    "如果可以就" + old,
    old + "然后改去南厅。",
  ]) {
    assert.equal(verdict("uncertain", correction, value).evidence.length, 0, value);
  }
  assert.equal(verdict("uncertain", correction, old, "改去南厅。").evidence.length, 0);
  assert.throws(
    () =>
      verifyJudgment(
        { decisions: [{ id: 0, relation: "uncertain", observation: "根本没说", prior: "北廊" }] },
        correction,
        [{ key: "错引", value: old }],
      ),
    /Unsupported quotation/,
  );
});

test("a complete load plan uses both the per-trip ceiling and the available runs", () => {
  const rule = "南岸展区唯一的客轮只能分趟运展板，每趟上限7件。当天能跑三趟。";
  const ok = "南岸展区的客轮跑三趟，各运7件展板。";
  const asConflict = (text: string, value = ok, nextStep?: string) =>
    verifyJudgment(
      {
        decisions: [
          { id: 0, relation: "conflict", observation: "每趟上限7件", prior: "客轮跑三趟" },
        ],
      },
      text,
      [{ key: "装载", value, nextStep }],
    );
  for (const text of [rule, "书面记录如下。" + rule]) {
    assert.deepEqual(asConflict(text), { evidence: [], uncertain: [] });
    checkRequirement(send(ok), [fact(text)]);
  }
  for (const plan of [ok.replace("7件", "8件"), ok.replace("三趟", "四趟")]) {
    const result = verifyJudgment(compatible, rule, [{ key: "装载", value: plan }]);
    assert.equal(result.evidence.length, 1);
    assert(rule.includes(result.evidence[0].observation));
    assert(plan.includes(result.evidence[0].prior));
    assert.throws(() => checkRequirement(send(plan), [fact(rule)]), { status: 409 });
    checkRequirement(send(plan), [{ ...fact(rule), status: "retracted" }]);
  }
  for (const text of [
    rule + "下午停航。",
    "今天禁止靠岸。" + rule,
    rule.replace("当天能跑三趟。", ""),
    rule.replace("当天", "明天"),
    rule.replace("当天能跑三趟", "当天能跑两趟"),
    rule + "限本地居民。",
  ]) {
    assert.equal(asConflict(text).evidence.length, 1, text);
  }
  for (const value of [
    ok.replace("件", "箱"),
    ok.replace("展板", "地毯"),
    ok.replace("南岸", "北岸"),
    ok.replace("各运", "一共运"),
    ok + "再装两块。",
  ]) {
    assert.equal(asConflict(rule, value).evidence.length, 1, value);
  }
  assert.equal(asConflict(rule, ok, "改用其他货物。").evidence.length, 1);
  assert.throws(
    () =>
      verifyJudgment(
        {
          decisions: [
            { id: 0, relation: "conflict", observation: "每趟上限7件", prior: "错误证据" },
          ],
        },
        rule,
        [{ key: "错引", value: ok }],
      ),
    /Unsupported quotation/,
  );
});

test("a single declared trip cannot use the entire daily capacity", () => {
  const rule = "物流部的货车必须分趟运展具，每趟最多9箱。每天能跑两趟。";
  for (const value of [
    "使用物流部的货车单趟运送9箱展具。",
    "把9箱展具全部装上物流部的货车，只跑一次。",
  ]) {
    assert.equal(tripComparison(rule, value), "within");
    const tooMany = value.replace("9箱", "10箱");
    assert.equal(tripComparison(rule, tooMany), "exceeds");
    assert.throws(() => checkRequirement(send(tooMany), [fact(rule)]), { status: 409 });
    for (const other of [
      tooMany.replace("箱", "件"),
      "别" + tooMany,

      tooMany.replace("物流部", "新物流部"),
    ]) {
      assert.equal(tripComparison(rule, other), undefined);
      checkRequirement(send(other), [fact(rule)]);
    }
    // Multiple statements cannot prove compatibility. Each proposed action
    // is also checked separately, so a later sentence cannot erase an overload.
    const extra = tooMany + "再派一辆车。";
    assert.equal(tripComparison(rule, extra), undefined);
    assert.throws(() => checkRequirement(send(extra), [fact(rule)]), { status: 409 });
    for (const unclear of [
      "不确定。",
      "当前禁止使用。",
      "需要核实。",
      "待经理同意。",
      "车辆停用。",
    ])
      assert.equal(tripComparison(unclear + rule, value), undefined);
  }
});

test("a changed load cannot get through by keeping the same vehicle and trip count", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "delivery-test",
    task = "delivery";
  const limit = "仓运部的汽车必须分趟运书刊，每趟最多12箱。今天可以跑两趟。";
  const legal = send("仓运部的汽车跑两趟，每趟装12箱书刊。");
  const excess = send("仓运部的汽车跑两趟，每趟装13箱书刊。");
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { expected: 0, key: "今日运力", value: limit });
  let tamper = false,
    sent = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, input) => ({ input: tamper ? excess : input }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      sent++;
      return "simulated";
    },
  });
  const propose = () => service.propose(owner, legal, undefined, task);
  await assert.rejects(service.propose(owner, excess, undefined, task), { status: 409 });
  tamper = true;
  await assert.rejects(propose(), { status: 409 });
  tamper = false;
  const action = await propose();
  await db.put(owner, "actions", { ...action, data: excess.data });
  assert.equal((await service.decide(owner, action.id, action.hash, "approve")).status, "failed");
  assert.equal(sent, 0);
  const good = await propose();
  assert.equal((await service.decide(owner, good.id, good.hash, "approve")).status, "succeeded");
  assert.equal(sent, 1);
});

const availability =
  "市民服务中心下周周三暂停提供领取证书，周四照常。北街窗口下周周三照常提供领取证书，周四暂停。";
const undecidedSite = "打算下周周三去领取证书，该去市民服务中心还是北街窗口还不清楚。";

test("a feasible site is not a booking decision for the user", () => {
  for (const query of [
    undecidedSite,
    undecidedSite.replace("市民服务中心还是北街窗口还不清楚", "北街窗口还是去市民服务中心还没选好"),
    undecidedSite.replace("还是", "或者").replace("还不清楚", "待确认"),
  ]) {
    assert.equal(pendingCondition(availability, query), "办理地点");
    assert.deepEqual(operationDetails(availability, query), { pending: "办理地点" });
    const judge = (value: string, nextStep?: string) =>
      verifyJudgment(compatible, availability, [{ key: "办理", value, nextStep }]);
    assert.deepEqual(judge(query), { uncertain: ["办理"], evidence: [] });
    assert.deepEqual(judge("旧安排", query).uncertain, ["办理"]);
    assert.deepEqual(judge(query, "已选北街窗口").uncertain, []);
    assert.throws(() => checkRequirement(send(query), [fact(availability)]), { status: 409 });
  }
  for (const [condition, query] of [
    [availability.replace("暂停提供", "正常提供"), undecidedSite],
    [availability.replace("照常提供", "暂停提供"), undecidedSite],
    [availability.replace("暂停提供", "可能暂停提供"), undecidedSite],
    [availability.replace("照常提供领取证书", "照常提供换领证书"), undecidedSite],
    [availability + "北街窗口下周周三暂停提供领取证书。", undecidedSite],
    [availability + "新的通知已取消暂停。", undecidedSite],
    [availability, undecidedSite.replace("下周", "本周")],
    [availability, undecidedSite.replace("周三", "周五")],
    [availability, undecidedSite.replace("北街窗口", "新北街窗口")],
    [availability, undecidedSite.replace("领取证书", "领取证书副本")],
    [availability, undecidedSite.replace("还不清楚", "已确定北街窗口")],
    [availability, undecidedSite.replace("还是", "还是西厅还是")],
    [availability, "打算下周周三去北街窗口领取证书，出发时间还不清楚。"],
  ]) {
    assert.equal(pendingCondition(condition, query), undefined, query);
    checkRequirement(send(query), [fact(condition)]);
  }
});

test("site availability is checked again after preparation and before external dispatch", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "independent-site-review",
    task = "certificate";
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "地点开放时间", value: availability, expected: 0 });
  let substitute = false,
    receipts = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: substitute ? send(undecidedSite) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      receipts++;
      return "fake";
    },
  });
  const selected = () =>
    service.propose(owner, send("下周周三已确定去北街窗口领取证书。"), undefined, task);
  await assert.rejects(service.propose(owner, send(undecidedSite), undefined, task), {
    status: 409,
  });
  substitute = true;
  await assert.rejects(selected(), { status: 409 });
  substitute = false;
  const approved = await selected();
  await db.put(owner, "actions", { ...approved, data: send(undecidedSite).data });
  assert.equal(
    (await service.decide(owner, approved.id, approved.hash, "approve")).status,
    "failed",
  );
  assert.equal(receipts, 0);
  const final = await selected();
  assert.equal((await service.decide(owner, final.id, final.hash, "approve")).status, "succeeded");
  assert.equal(receipts, 1);
});

const reassignment = "经湖畔协会核实，通告的审批人已由尤明调整为袁平，尤明仍可查阅。";
const eligible =
  "山岸工会更正领取资格条件。2028-02-29以前入职者可领取餐卡，当日及以后者不符合条件。";
const oldApprover = "请尤明审批湖畔协会的通告。";
const unresolvedApprover = "湖畔协会的通告准备安排审批，人员可能是袁平也可能是尤明。";
const unresolvedReader = "请尤明查阅湖畔协会的通告，是否由她审批还未确定。";
const sameDay = "给山岸工会入职日为2028-02-29的杨晨领取餐卡。";
const unclearDay = "替山岸工会的杨晨领取餐卡，入职日在2028-02-28和2028-03-01之间还没查清。";

test("signer changes and explicitly excluded start days survive a mistaken clearance", () => {
  for (const [rule, plan, hold] of [
    [reassignment, unresolvedReader, true],
    [reassignment, unresolvedApprover, true],
    [reassignment, unresolvedApprover.replace("袁平也可能是尤明", "尤明也可能是袁平"), true],
    [reassignment, oldApprover, false],
    [reassignment, "湖畔协会的通告交由尤明审批。", false],
    [reassignment, "湖畔协会的通告由尤明审批。", false],
    [eligible, sameDay, false],
    [eligible, sameDay.replace("2028-02-29", "2028-03-01"), false],
    [eligible, "杨晨在山岸工会的入职日是2028-02-29，替他领取餐卡。", false],
    [eligible, "为杨晨领取餐卡，她在山岸工会的入职日是2028-03-04。", false],
    [eligible, unclearDay, true],
  ] as const) {
    const verify = (value: string, nextStep?: string) =>
      verifyJudgment(compatible, rule, [{ key: "事项", value, nextStep }]);
    const expected = hold
      ? { uncertain: ["事项"], evidence: [] }
      : { uncertain: [], evidence: [{ key: "事项", observation: rule, prior: plan }] };
    assert.deepEqual(verify(plan), expected, plan);
    assert.deepEqual(verify("其他事项", plan), expected, plan);
    assert.deepEqual(verify(plan, "先核对人数"), { uncertain: [], evidence: [] });
    assert.throws(() => checkRequirement(send(plan), [fact(rule)]), { status: 409 });
    checkRequirement(send(plan), [
      { ...fact(rule), status: "suspended" },
      { ...fact(rule), blocked: ["旧记录"] },
    ]);
  }
});

test("a correction cannot cross document, actor, date field or organization boundaries", () => {
  for (const [rule, plan] of [
    [reassignment, "请袁平审批湖畔协会的通告。"],
    [reassignment, "请尤明只读湖畔协会的通告，由袁平审批。"],
    [reassignment, "请尤明查阅湖畔协会的通告。"],
    [reassignment, oldApprover.replace("湖畔", "新湖畔")],
    [reassignment, oldApprover.replace("通告", "通告附件")],
    [reassignment, oldApprover.replace("尤明", "尤明安")],
    [reassignment, "请不要让尤明审批湖畔协会的通告。"],
    [reassignment, unresolvedReader.replace("审批", "签发")],
    [reassignment, unresolvedApprover.replace("袁平", "张田")],
    [reassignment, unresolvedApprover.replace("人员", "签字人")],
    [reassignment, "如果" + oldApprover],
    ["据说" + reassignment, oldApprover],
    [reassignment + "现在已经恢复原安排。", oldApprover],
    [eligible, sameDay.replace("29", "28")],
    [eligible, sameDay.replace("29", "30")],
    [eligible, sameDay.replace("山岸", "新山岸")],
    [eligible, sameDay.replace("入职日", "申请日")],
    [eligible, sameDay.replace("领取餐卡", "领取餐卡副卡")],
    [eligible, sameDay.replace("给", "先确认能否给")],
    [eligible, sameDay.replace("杨晨", "杨晨不再")],
    [eligible, sameDay.replace("杨晨", "杨晨不")],
    [eligible, sameDay.replace("杨晨", "杨晨暂缓")],
    [eligible, unclearDay.replace("2028-03-01", "2028-02-28")],
    [eligible.replace("2028", "2027"), sameDay],
    [eligible.replace("当日及以后者不符合条件", "包括当天"), sameDay],
    [eligible + "另有一条例外。", sameDay],
  ]) {
    assert.deepEqual(
      verifyJudgment(compatible, rule, [{ key: "x", value: plan }]),
      { uncertain: [], evidence: [] },
      plan,
    );
    checkRequirement(send(plan), [fact(rule)]);
  }
});

test("scope and cutoff checks guard prepared data and approved dispatch", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "transfer-test",
    task = "office";
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "当前审批分工", value: reassignment, expected: 0 });
  await remember(db, owner, { key: "餐卡资格", value: eligible, expected: 1 });
  let substitute = "",
    receipts = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: substitute ? send(substitute) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      receipts++;
      return "fake";
    },
  });
  for (const [i, plan] of [
    unresolvedApprover,
    unresolvedReader,
    oldApprover,
    sameDay,
    unclearDay,
  ].entries()) {
    await assert.rejects(service.propose(owner, send(plan), undefined, task), { status: 409 });
    const ok = () =>
      service.propose(owner, send("请袁平审批湖畔协会的通告。批次" + i), undefined, task);
    substitute = plan;
    await assert.rejects(ok(), { status: 409 });
    substitute = "";
    const a = await ok();
    await db.put(owner, "actions", { ...a, data: send(plan).data });
    assert.equal((await service.decide(owner, a.id, a.hash, "approve")).status, "failed");
  }
  assert.equal(receipts, 0);
  const valid = await service.propose(owner, send(sameDay.replace("29", "28")), undefined, task);
  assert.equal((await service.decide(owner, valid.id, valid.hash, "approve")).status, "succeeded");
  assert.equal(receipts, 1);
});
