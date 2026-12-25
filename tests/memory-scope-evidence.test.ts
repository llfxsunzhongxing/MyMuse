import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeMemory, scopeEvidence, verifyJudgment } from "../apps/server/src/memory-judge.ts";

test("a restriction and a separate always-open place keep their own scope", () => {
  const observation = "今天展览区维修停用。客服中心照常开放。";
  assert.deepEqual(scopeEvidence(observation, "今天我只去客服中心。"), {
    openPlace: "客服中心照常开放",
  });
  for (const value of [
    "我只去客服中心仓库。",
    "我不只去客服中心。",
    "我可能只去客服中心。",
    "我只去展览区。",
    "只去客服中心，之后还要去展览区。",
  ])
    assert.equal(scopeEvidence(observation, value), undefined);
  assert.equal(scopeEvidence("如果通过验收，客服中心照常开放。", "我只去客服中心。"), undefined);
  assert.equal(scopeEvidence("客服中心是否一直开放尚待确认。", "我只去客服中心。"), undefined);
});

test("a named colleague can travel while the original person stays on site", () => {
  const rule = "我上午必须留在总台。我与季文均可去东站办手续。";
  const plan = "我按要求留在总台，季文今天去东站办手续。";
  assert.deepEqual(scopeEvidence(rule, plan), {
    self: "我按要求留在总台",
    other: "季文今天去东站办手续",
    eligibility: "我与季文均可去东站办手续",
  });
  for (const value of [
    "我今天去东站办手续。",
    "我留在总台，季文可能去东站。",
    "我留在总台，许清今天去东站。",
    "我留在总台，季文和我今天去东站。",
    "我留在总台，季文今天不去东站。",
    "如果我留在总台，季文今天去东站。",
  ])
    assert.equal(scopeEvidence(rule, value), undefined);
  assert.equal(scopeEvidence("只有我能去东站办手续。", plan), undefined);
});

test("scope excerpts never waive an independent restriction or an invalid quotation", () => {
  const observation = "服务点全天开放。本人不得离开岗位。";
  const prior = [{ key: "外出", value: "我只去服务点。" }];
  assert.ok(scopeEvidence(observation, prior[0].value));
  const decision = {
    id: 0,
    relation: "conflict",
    observation: "本人不得离开岗位",
    prior: "我只去服务点",
  };
  const result = verifyJudgment({ decisions: [decision] }, observation, prior);
  assert.equal(result.evidence.length, 1);
  assert.throws(
    () => verifyJudgment({ decisions: [{ ...decision, prior: "我去别处" }] }, observation, prior),
    /Unsupported quotation/,
  );
});

test("only quote confirmed inventory for the requested source and item; do not replace a pending decision", async (t) => {
  const oldModel = process.env.MYMUSE_MEMORY_MODEL;
  const oldKey = process.env.MYMUSE_MEMORY_API_KEY;
  process.env.MYMUSE_MEMORY_MODEL = "local-fixture";
  process.env.MYMUSE_MEMORY_API_KEY = "local-fixture";
  t.after(() => {
    if (oldModel === undefined) delete process.env.MYMUSE_MEMORY_MODEL;
    else process.env.MYMUSE_MEMORY_MODEL = oldModel;
    if (oldKey === undefined) delete process.env.MYMUSE_MEMORY_API_KEY;
    else process.env.MYMUSE_MEMORY_API_KEY = oldKey;
  });
  const observation = "南山书屋的绘本已全部借出，自己的画册仍可借。";
  const plan = "向南山书屋借画册，谁来取还在讨论。";
  async function probe(text: string, value: string, nextStep?: string) {
    let hint: unknown;
    let calls = 0;
    const result = await judgeMemory(
      text,
      [{ key: "借阅", value, nextStep }],
      async (_url, init) => {
        calls++;
        const messages = JSON.parse(String(init?.body)).messages;
        hint = JSON.parse(messages[1].content).prior[0].availableStock;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  checks: [{ id: 0, feasible: true, blocked: true }],
                  decisions: [{ id: 0, relation: "uncertain" }],
                }),
              },
            },
          ],
        });
      },
    );
    assert.equal(calls, 1);
    assert.deepEqual(result?.uncertain, ["借阅"]);
    return hint;
  }
  assert.deepEqual(await probe(observation, plan), {
    source: "南山书屋",
    item: "画册",
    statement: observation.slice(0, -1),
  });
  assert.equal(await probe(observation, plan.replace("南山", "北湖")), undefined);
  assert.equal(await probe(observation, plan.replace("画册", "绘本")), undefined);
  assert.equal(await probe(observation + "必须本人领取。", plan), undefined);
  assert.equal(await probe(observation, plan, "改去东门领票。"), undefined);
  assert.equal(await probe(observation + "南山书屋库存待核实。", plan), undefined);
});
