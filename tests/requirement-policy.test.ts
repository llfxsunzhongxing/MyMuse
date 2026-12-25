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
