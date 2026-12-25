import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import {
  depletedSupply,
  intervalClause,
  pendingArgument,
  pendingPermission,
  verifyJudgment,
} from "../apps/server/src/memory-judge.ts";
import { type Fact, remember } from "../apps/server/src/personal.ts";
import { checkPresence, comparePresence, sharedHours } from "../apps/server/src/presence-policy.ts";

const duty = "讲堂确认了我今天上午八点到十一点的安排。必须本人在图书馆全程值班。美术中心在外地。";
const visit = "我今天上午九点在美术中心现场验票。";
const day = "2026-10-07T01:00:00Z";
const fact: Fact = {
  key: "排班",
  source: "排班表",
  value: duty,
  from: day,
  known: day,
  status: "active",
  layer: "fact",
  depends: [],
  revision: 1,
};
const message = (body: string) => ({
  kind: "email.send" as const,
  data: { subject: "行程", to: ["unit@example.invalid"], body, cc: [], bcc: [], attachmentIds: [] },
});
test("an overlapping point needs the same person and distinct confirmed venues", () => {
  const relation = (v: string, r = duty) => comparePresence(r, v)?.relation;
  assert.equal(relation(visit), "simultaneousSites");
  assert.equal(relation(visit.replace("九点", "八点")), "simultaneousSites");
  assert.equal(relation(visit.replace("九点", "十点到十一点")), "simultaneousSites");
  assert.equal(relation(visit.replace("美术中心", "图书馆")), "sameSite");
  assert.equal(relation("请丁工在今天上午九点代我去美术中心取单。"), "delegated");
  for (const v of [
    "我今天上午九点在美术中心远程签到。",
    "请同事找我今天上午九点在美术中心现场值班。",
    "我明天上午九点在美术中心现场值班。",
    "我今天上午九点在美术中心线上打卡。",
    "我今天上午九点在活动室现场值班。",
    "我今天上午九点在美术中心现场值班吗？",
    visit.replace("九点", "十一点"),
    visit.replace("九点", "九点半"),
    visit.replace("九点", "九点或十点"),
    visit.replace("上午", ""),
    visit.replace("我今天", "我不打算今天"),
    visit.replace("在美术中心", "不去美术中心"),
    visit.replace("现场", "不现场"),
    visit.replace("九点", "九点左右"),
  ])
    assert.equal(relation(v), undefined, v);
  for (const rule of [
    duty + "排班已取消。",
    "如果" + duty,
    duty.replace("必须本人", "同事"),
    duty.replace("在外地", "在隔壁"),
    duty.replace("十一点", "十一点半"),
    duty.replace("八点", "十二点"),
  ])
    assert.equal(relation(visit, rule), undefined, rule);
  assert.equal(sharedHours("今天上午八点到十一点在指定地点", "今天上午十点到十一点现场值班"), 1);
});
test("the action check uses the original local date and current active scope", () => {
  const guard = (p: string, f = fact, now = day, z = "Asia/Shanghai") =>
    checkPresence(message(p), [f], now, z);
  assert.throws(() => guard("备忘\n" + visit + "\n" + duty), { status: 409 });
  for (const changed of [
    { blocked: ["其他依据"] },
    { status: "retracted" as const },
    { status: "disputed" as const },
    { layer: "conclusion" as const },
  ])
    guard(visit, { ...fact, ...changed });
  guard(visit, fact, "2026-10-07T16:01:00Z");
  assert.throws(
    () => guard(visit, { ...fact, value: duty.replace("今天", "明天") }, "2026-10-07T16:01:00Z"),
    { status: 409 },
  );
  const dst = { ...fact, known: "2026-03-08T05:30:00Z", value: duty.replace("今天", "明天") };
  assert.throws(() => guard(visit, dst, "2026-03-09T04:01:00Z", "America/New_York"), {
    status: 409,
  });
  guard(visit, dst, "2026-03-10T04:01:00Z", "America/New_York");
});

test("the date hint quotes only a single unambiguous applicable clause", () => {
  const rule = "按受理日为准，自2028-02-28至2028-03-02含首尾，免收手续费，其余日期收取手续费。";
  for (const day of ["2028-02-28", "2028-02-29", "2028-03-02"])
    assert.equal(intervalClause(rule, "受理日为" + day)?.applies, "免收手续费");
  for (const day of ["2028-02-27", "2028-03-03"])
    assert.equal(intervalClause(rule, "受理日为" + day)?.applies, "收取手续费");
  for (const v of [
    "申请日为2028-02-29",
    "受理日2028-02-30",
    "受理日2028-03-031",
    "受理日是否包含在内还没有结论",
    "受理日2028-02-29前",
  ])
    assert.equal(intervalClause(rule, v), undefined);
  assert.equal(intervalClause("如果" + rule, "受理日为2028-03-02"), undefined);
  assert.equal(intervalClause(rule.replace("其余日期", "周四"), "受理日为2028-03-03"), undefined);
  for (const v of ["是否可行还没有结论", "走路还是开车正在考虑中", "在剧院和书店之间还没做出选择"])
    assert(pendingArgument(v), v);
  assert(!pendingArgument("这件事情已有结论"));
});
test("a simultaneous personal commitment cannot be auto-cleared by model compatibility", () => {
  const prior = [
    visit,
    visit.replace("美术中心", "图书馆"),
    "请丁工今天上午九点代我去美术中心拿票。",
  ].map((value, i) => ({ key: "k" + i, value }));
  const raw = { decisions: prior.map((_, id) => ({ id, relation: "compatible" })) };
  assert.deepEqual(verifyJudgment(raw, duty, prior), { evidence: [], uncertain: ["k0"] });
  assert.deepEqual(
    verifyJudgment(
      raw,
      duty,
      prior.map((p) => ({ ...p, value: "整理资料", nextStep: p.value })),
    ).uncertain,
    ["k0"],
  );
});
test("generated, prepared and stored actions are checked against active same-agent facts", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "presence-owner",
    task = "dispatch",
    safe = visit.replace("美术中心", "图书馆");
  let writes = 0,
    replace = false;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_owner, input) => ({ input: replace ? message(visit) : input }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      writes++;
      return "local";
    },
  });
  const propose = (value: string, agent = "default") =>
    service.propose(owner, message(value), undefined, task, undefined, agent);
  const activate = (agentId: string) =>
    db.put(owner, "tasks", { id: task, status: "running", agentId });
  await activate("default");
  await remember(db, owner, { key: "值班", value: duty, expected: 0 });
  await assert.rejects(propose(visit), { status: 409 });
  replace = true;
  await assert.rejects(propose(safe), { status: 409 });
  replace = false;
  assert.equal((await db.list(owner, "actions")).length, 0);
  const old = await propose(safe);
  await db.put(owner, "actions", { ...old, data: message(visit).data });
  const result = await service.decide(owner, old.id, old.hash, "approve");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /本人到场/);
  assert.equal(writes, 0);
  for (const [scope, text] of [
    ["default", safe],
    ["separate", visit],
  ]) {
    await activate(scope);
    const fresh = await propose(text, scope);
    assert.equal(
      (await service.decide(owner, fresh.id, fresh.hash, "approve")).status,
      "succeeded",
    );
  }
  await activate("default");
  await remember(db, owner, { key: "值班", value: "排班已解除。", expected: 1 });
  const valid = await propose(visit);
  assert.equal((await service.decide(owner, valid.id, valid.hash, "approve")).status, "succeeded");
  assert.equal(writes, 3);
});

test("availability has a separate source and item and never grants access", () => {
  const rule = "晨星书社的数字相机已全部借出，小型脚架可以借。大地分社的数字相机可借。";
  const a = "请常老师去晨星书社借数字相机，谁来背还没决定。";
  const b = "在晨星书社和大地分社中找一家借数字相机，找哪家尚未敲定。";
  assert.equal(depletedSupply(rule, a)?.selecting, false);
  assert.equal(depletedSupply(rule, b)?.selecting, true);
  assert.equal(depletedSupply(rule, "向大地分社借数字相机。"), undefined);
  assert.equal(depletedSupply(rule, "向晨星书社借小型脚架。"), undefined);
  assert.equal(depletedSupply(rule, "不用去晨星书社借数字相机。"), undefined);
  assert.equal(depletedSupply(rule + "晨星书社的相机已归还。", a), undefined);
  for (const value of [a, b]) {
    assert.deepEqual(
      verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, rule, [
        { key: "行程", value },
      ]).uncertain,
      ["行程"],
    );
  }
});

test("the unresolved choice can be the operation or the item, even for a known actor", () => {
  const rule = "林景是校对员，苏然是撰稿人。各方都能查看样稿，只有校对员才能发布样稿。";
  const plan = "请苏然去编辑部，由他查看样稿还是发布样稿尚未决定。";
  assert.equal(pendingPermission(rule, plan)?.actual, "撰稿人");
  for (const value of [
    plan.replace("苏然", "林景"),
    plan.replace("发布样稿", "复印样稿"),
    plan.replace("尚未决定", "均已取消"),
    "请苏然查看样稿，是否带文具还没确定。",
  ])
    assert.equal(pendingPermission(rule, value), undefined);
  assert.equal(pendingPermission(rule + "两位都有例外权限。", plan), undefined);
  assert.deepEqual(
    verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, rule, [
      { key: "任选", value: plan },
    ]).uncertain,
    ["任选"],
  );
  assert.equal(
    depletedSupply("光华音像的光盘已全部借出。", "找光华音像借，光盘还是书本还得确认。")?.selecting,
    true,
  );
});
