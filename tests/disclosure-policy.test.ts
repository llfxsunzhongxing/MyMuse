import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import { disclosureNeedsReview } from "../apps/server/src/disclosure-policy.ts";
import { verifyJudgment } from "../apps/server/src/memory-judge.ts";
import { remember } from "../apps/server/src/personal.ts";

const revoked = "今天确认，我收回了对外公开晨岚计划书的许可，内部查阅不受影响。";
const pending = "处理晨岚计划书，可能留在本地也可能对外公开，使用方式待确认。";
const internal = "在内部会议上阅读晨岚计划书。";
const send = "向外部发送晨岚计划书。";

test("an unresolved use of a withdrawn disclosure right is not authorization", () => {
  for (const observation of [
    revoked,
    "我已撤回了晨岚计划书的外发授权。",
    "晨岚计划书的对外分享权限被撤销。",
    "晨岚计划书禁止外传。",
    "禁止公开发布晨岚计划书。",
  ]) {
    for (const plan of [pending, send, "晨岚计划书将公开发布。"])
      assert.equal(disclosureNeedsReview(observation, plan), true, observation + plan);
    for (const plan of [
      internal,
      "不要外发晨岚计划书。",
      "晨岚计划书不再向外部发送。",
      "晨岚计划书仅存内部，另外公开发布天气预报。",
      "对外公开研发月报。",
      observation,
    ])
      assert.equal(disclosureNeedsReview(observation, plan), false, observation + plan);
  }
  for (const observation of [
    "如果晨岚计划书禁止外传，怎么办？",
    "考虑撤销晨岚计划书的外发授权",
    "晨岚计划书的外发权限已恢复",
    "我并未撤回对外公开晨岚计划书的许可",
    "晨岚计划书禁止外传的限制已解除。",
  ])
    assert.equal(disclosureNeedsReview(observation, pending), false, observation);
  const prior = [
    { key: "方式", value: pending },
    { key: "阅读", value: internal },
    { key: "后续", value: internal, nextStep: send },
  ];
  const decisions = prior.map((_, id) => ({ id, relation: "compatible" }));
  const result = verifyJudgment({ decisions }, revoked, prior);
  assert.deepEqual(result.uncertain, ["方式", "后续"]);
  assert.deepEqual(result.evidence, []);
  assert.equal(
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation: revoked, prior: send }] },
      revoked,
      [{ key: "发送", value: send }],
    ).evidence.length,
    1,
  );
});

test("task proposals validate active facts and the final prepared payload within the assigned scope", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "local";
  const task = "dispatch";
  const input = (body: string) => ({
    kind: "email.send" as const,
    data: {
      subject: "复核",
      body,
      to: ["recipient@example.invalid"],
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  });
  let writes = 0;
  let replace = false;
  const service = new ActionService(db, {
    connected: async () => true,
    prepare: async (_o, intent) => ({ input: replace ? input(send) : intent }),
    execute: async (_o, _i, _c, _v, guard) => {
      assert(guard);
      await guard();
      writes++;
      return "test receipt";
    },
  });
  const propose = (text: string, scope = "default") =>
    service.propose(owner, input(text), undefined, task, undefined, scope);
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "公开范围", value: revoked, expected: 0 });
  for (const text of [send, pending]) {
    await assert.rejects(propose(text), { status: 409 });
    assert.equal((await db.list(owner, "actions")).length, 0);
  }
  replace = true;
  await assert.rejects(propose(internal), { status: 409 });
  replace = false;
  const forged = await propose(internal);
  // Emulate an old pending proposal saved without the new preflight.
  await db.put(owner, "actions", { ...forged, data: input(send).data });
  const refused = await service.decide(owner, forged.id, forged.hash, "approve");
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /对外分享/);
  assert.equal(writes, 0);
  replace = false;
  const valid = await propose(internal);
  assert.equal((await service.decide(owner, valid.id, valid.hash, "approve")).status, "succeeded");
  assert.equal(writes, 1);
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "other" });
  const other = await propose(send, "other");
  assert.equal((await service.decide(owner, other.id, other.hash, "approve")).status, "succeeded");
  await db.put(owner, "tasks", { id: task, status: "running", agentId: "default" });
  await remember(db, owner, { key: "公开范围", value: "重新授权发布晨岚计划书。", expected: 1 });
  await remember(db, owner, { key: "存疑", value: revoked, expected: 2, status: "disputed" });
  await remember(db, owner, { key: "旧推断", value: revoked, expected: 3, layer: "conclusion" });
  const fresh = await propose(send);
  assert.equal((await service.decide(owner, fresh.id, fresh.hash, "approve")).status, "succeeded");
  assert.equal(writes, 3);
});
