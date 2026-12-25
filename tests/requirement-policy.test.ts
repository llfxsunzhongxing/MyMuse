import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import {
  pendingArgument,
  variantMeaning,
  verifyJudgment,
} from "../apps/server/src/memory-judge.ts";
import { type Fact, remember } from "../apps/server/src/personal.ts";
import { checkRequirement, unresolvedRequirement } from "../apps/server/src/requirement-policy.ts";

const rule = "文艺中心已经停用纸质票，入场只接受电子票。纸质票和电子票均已发送。";
const plan = "凭随身的票进入文艺中心，带的是不是电子票还没有核实。";
const verified = "凭电子票进入文艺中心。";
const send = (body: string) => ({
  kind: "email.send" as const,
  data: {
    body,
    subject: "入场安排",
    to: ["ops@example.invalid"],
    cc: [],
    bcc: [],
    attachmentIds: [],
  },
});
test("knowing the rule cannot certify the version actually presented", () => {
  assert.equal(pendingArgument(plan), true);
  assert.equal(unresolvedRequirement(rule, plan)?.required, "电子票");
  assert.equal(unresolvedRequirement(rule, plan.replace("是不是", "是否为"))?.scope, "文艺中心");
  assert.equal(
    unresolvedRequirement(
      "浦江学会已废止旧版登记单，现仅认可新版单。",
      "去浦江学会递交申请，手头的是否是新版单仍未确认。",
    )?.required,
    "新版单",
  );
  const raw = { decisions: [{ id: 0, relation: "compatible" }] };
  assert.deepEqual(verifyJudgment(raw, rule, [{ key: "entry", value: plan }]).uncertain, ["entry"]);
  assert.deepEqual(
    verifyJudgment(raw, rule, [{ key: "entry", value: "整理票据", nextStep: plan }]).uncertain,
    ["entry"],
  );
  for (const v of [
    verified,
    plan.replace("文艺中心", "戏剧中心"),
    plan.replace("电子票", "团体票"),
    plan.replace("还没有核实", "已经核实"),
    "先核实" + plan,
    "放弃" + plan,
    "已经凭电子票进入文艺中心，纪念品是不是新版还没有确认。",
  ])
    assert.equal(unresolvedRequirement(rule, v), undefined, v);
  for (const r of [
    rule.replace("已经", "尚未"),
    rule.replace("只接受", "也接受"),
    rule + "纸质票可继续使用。",
    rule + rule,
  ])
    assert.equal(unresolvedRequirement(r, plan), undefined, r);
});
test("the stored and prepared actions must satisfy the current same-scope condition", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  let invoked = 0,
    replace = false;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: replace ? send(plan) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      invoked++;
      return "receipt";
    },
  });
  const o = "rule",
    id = "review";
  await db.put(o, "tasks", { id, status: "running", agentId: "default" });
  await remember(db, o, { key: "进场", value: rule, expected: 0 });
  const propose = (v: string) => service.propose(o, send(v), undefined, id);
  await assert.rejects(propose(plan), { status: 409 });
  replace = true;
  await assert.rejects(propose(verified), { status: 409 });
  replace = false;
  assert.equal((await db.list(o, "actions")).length, 0);
  const pending = await propose(verified);
  await db.put(o, "actions", { ...pending, data: send(plan).data });
  const result = await service.decide(o, pending.id, pending.hash, "approve");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /尚未核实/);
  assert.equal(invoked, 0);
  const prepared = await propose(verified);
  assert.equal(
    (await service.decide(o, prepared.id, prepared.hash, "approve")).status,
    "succeeded",
  );
  assert.equal(invoked, 1);
});
test("restrictions in a disputed conclusion never independently stop a task", () => {
  const f: Fact = {
    key: "票据",
    value: rule,
    revision: 1,
    from: "2026-01-01T00:00:00Z",
    known: "2026-01-01T00:00:00Z",
    layer: "fact",
    status: "active",
    source: "人工",
    depends: [],
  };
  assert.throws(() => checkRequirement(send(plan), [f]), { status: 409 });
  checkRequirement(send(plan), [
    { ...f, layer: "conclusion" },
    { ...f, status: "disputed" },
    { ...f, blocked: ["其他"] },
  ]);
});

test("uncertainty is a hold, not a reason to invalidate an unverified credential", () => {
  const verdict = {
    decisions: [{ id: 0, relation: "conflict", observation: "只接受电子票", prior: "凭随身的票" }],
  };
  const inspect = (value: string) => verifyJudgment(verdict, rule, [{ key: "入场", value }]);
  assert.deepEqual(inspect(plan), { uncertain: ["入场"], evidence: [] });
  assert.equal(inspect("凭随身的票入场，已经核实是纸质票。").evidence.length, 1);
  assert.equal(inspect(plan + "还要使用纸质票。").evidence.length, 1);
  assert.throws(
    () =>
      verifyJudgment({ decisions: [{ ...verdict.decisions[0], observation: "虚构条件" }] }, rule, [
        { key: "入场", value: plan },
      ]),
    /quotation/,
  );
});
test("variant hints preserve exact source text and abstain on ambiguity", () => {
  const fact = "检查员已确认白底是访客证，黑底是工作证。";
  assert.equal(variantMeaning(fact, "凭黑底证进入园区。")?.identifiedAs, "黑底是工作证");
  assert.equal(variantMeaning(fact, "凭白底证进入园区。")?.identifiedAs, "白底是访客证");
  assert.equal(variantMeaning(fact, "凭白底票进入园区。"), undefined);
  assert.equal(variantMeaning(fact + "黑底是无效证。", "凭黑底证进入园区。"), undefined);
  assert.equal(variantMeaning(fact, "凭黑底证进入园区，是否换证还没核实。"), undefined);
});

const settlement =
  "社团发来了更正。河畔剧场调整车费政策。按付款日为准，2028-03-01前不予报销，自2028-03-01起允许报销。";
const claim = "给河畔剧场这笔付款日为2028-02-29的车费报销。";
const booking =
  "湖滨仓库提供收音机的代送服务，超过两台必须预约，最多两台时允许免预约。现有数量能调整。";
const three = "不预约，用湖滨仓库的代送服务取三台收音机。";
const decision = (ruleText: string, value: string, nextStep?: string, relation = "compatible") =>
  verifyJudgment({ decisions: [{ id: 0, relation }] }, ruleText, [{ key: "r", value, nextStep }]);

test("only the selected day and binding scope can establish a settlement conflict", () => {
  for (const relation of ["compatible", "uncertain"]) {
    const result = decision(settlement, claim, undefined, relation);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.uncertain.length, 0);
    assert.ok(settlement.includes(result.evidence[0].observation));
    assert.ok(claim.includes(result.evidence[0].prior));
  }
  for (const s of [
    claim.replace("02-29", "03-01"),
    claim.replace("02-29", "03-02"),
    claim.replace("02-29", "02-30"),
    claim.replace("付款日", "申请日"),
    claim.replace("车费", "学费"),
    claim.replace("车费", "火车费"),
    claim.replace("车费", "车费补贴"),
    claim.replace("河畔", "东河畔"),
    claim.replace("报销", "不报销"),
    "询问" + claim,
    "假设" + claim,
    "不要" + claim,
    claim + "另有其他规则。",
    claim.replace("为", "可能为"),
  ]) {
    assert.equal(decision(settlement, s).evidence.length, 0, s);
  }
  assert.equal(decision(settlement, claim, "只查看规则").evidence.length, 0);
  assert.equal(decision(settlement + "通知已撤回。", claim).evidence.length, 0);
  assert.equal(decision(settlement.replace("2028-03-01", "2028-03-02"), claim).evidence.length, 0);
  assert.throws(
    () =>
      verifyJudgment(
        { decisions: [{ id: 0, relation: "conflict", observation: "编造条款", prior: "不相干" }] },
        settlement,
        [{ key: "r", value: claim }],
      ),
    /quotation/,
  );
});

test("explicit bookings use a strict quantity comparison, never the possible range", () => {
  for (const q of ["三", "3", "十", "十二", "二十", "99"]) {
    const s = three.replace("三", q);
    assert.equal(decision(booking, s).evidence.length, 1, s);
  }
  for (const s of [
    "两",
    "2",
    "1",
    "零",
    "十一到十三",
    "三点五",
    "二或三",
    "最多三",
    "三十万",
    "-3",
    "2.5",
  ]) {
    assert.equal(decision(booking, three.replace("三", s)).evidence.length, 0, s);
  }
  for (const s of [
    three.replace("台", "件"),
    three.replace("不预约", "已经预约"),
    three.replace("湖滨", "南湖滨"),
    three.replace("收音机", "电脑"),
    three.replace("收音机", "收音机电池"),
    three.replace("不预约", "不允许不预约"),
    three.replace("代送", "上门安装"),
    "咨询" + three,
    "不要" + three,
    three.replace("三台", "三台还是四台"),
  ]) {
    assert.equal(decision(booking, s).evidence.length, 0, s);
  }
  assert.equal(decision(booking.replace("两台", "三台"), three).evidence.length, 0);
  assert.equal(decision(booking + "但有例外。", three).evidence.length, 0);
});

test("a short name of a credential must have a unique verbatim version", () => {
  const fact =
    "北方社区已停用旧版通行凭条，门卫仅接受新版通行凭条。管理员说蓝底的是新版，橙底的是旧版。";
  assert.deepEqual(variantMeaning(fact, "凭蓝底的通行凭条到北方社区。"), {
    item: "蓝底的通行凭条",
    identifiedAs: "蓝底的是新版",
  });
  assert.equal(variantMeaning(fact + "蓝底的是旧版。", "凭蓝底的通行凭条到北方社区。"), undefined);
  assert.equal(variantMeaning(fact, "凭蓝底的通行凭证到北方社区。"), undefined);
});

test("the current source is checked when creating, preparing and dispatching an action", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  let alter = false,
    writes = 0;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: alter ? send(three) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      writes++;
      return "ok";
    },
  });
  const owner = "fixture",
    task = "shopping";
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { expected: 0, key: "车费标准", value: settlement });
  await remember(db, owner, { expected: 1, key: "预约限制", value: booking });
  const propose = (s: string) => service.propose(owner, send(s), undefined, task);
  await assert.rejects(propose(claim), { status: 409 });
  alter = true;
  await assert.rejects(propose(verified), { status: 409 });
  alter = false;
  const ok = three.replace("三台", "两台");
  const pending = await propose(ok);
  await db.put(owner, "actions", { ...pending, data: send(three).data });
  const blocked = await service.decide(owner, pending.id, pending.hash, "approve");
  assert.equal(blocked.status, "failed");
  assert.match(blocked.error ?? "", /日期或数量/);
  assert.equal(writes, 0);
  const accepted = await propose(ok);
  assert.equal(
    (await service.decide(owner, accepted.id, accepted.hash, "approve")).status,
    "succeeded",
  );
  assert.equal(writes, 1);
});

test("a decision to borrow from that specific stock survives irrelevant packing choices", () => {
  const rule = "最新核实。晨星书社的数字相机已全部借出，配套镜头仍有。宇航书社的数字相机可借。";
  const item = "让陆秋去晨星书社从其库存里借数字相机，放进哪个盒子还没决定。";
  for (const v of [
    item,
    "向晨星书社借一台他们自己的数字相机。",
    "从晨星书社从该馆库存中借用数字相机。",
  ]) {
    const conflict = decision(rule, v, undefined, "uncertain");
    assert.equal(conflict.evidence.length, 1, v);
    assert.equal(conflict.evidence[0].observation, "晨星书社的数字相机已全部借出");
    assert.ok(v.includes(conflict.evidence[0].prior));
  }
  for (const v of [
    item.replace("晨星", "宇航"),
    item.replace("数字相机", "镜头"),
    item.replace("数字相机", "数字相机套"),
    item.replace("让陆秋", "不要让陆秋"),
    item.replace("让陆秋", "问陆秋是否"),
    item.replace("去晨星", "去北晨星"),
    item.replace("放进哪个盒子还没决定", "是否去还没决定"),
    "去晨星书社或宇航书社从其库存里借数字相机。",
    "从晨星书社借数字相机还是镜头待定。",
  ]) {
    assert.equal(decision(rule, v, undefined, "uncertain").evidence.length, 0, v);
  }
  assert.equal(decision(rule + "器材已归还。", item).evidence.length, 0);
  assert.equal(decision(rule, item, "换一家借").evidence.length, 0);
  const f: Fact = {
    key: "器材",
    value: rule,
    revision: 5,
    from: "2026-01-01T00:00:00Z",
    known: "2026-01-01T00:00:00Z",
    layer: "fact",
    status: "active",
    source: "人工",
    depends: [],
  };
  assert.throws(() => checkRequirement(send(item), [f]), { status: 409 });
  checkRequirement(send(item), [
    { ...f, layer: "conclusion" },
    { ...f, status: "retracted" },
  ]);
  checkRequirement(send(item.replace("晨星", "宇航")), [f]);
});
