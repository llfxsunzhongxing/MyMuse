import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { verifyJudgment } from "../apps/server/src/memory-judge.ts";
import { remember, snapshot } from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";
import { compareRounds, replayMemory } from "../benchmarks/memory-replay.ts";

const text = "每周三晚七点开始值班";
const prior = [{ key: "训练", value: "周三晚八点去游泳" }];
const conflict = {
  id: 0,
  relation: "conflict",
  observation: "周三晚七点开始值班",
  prior: "周三晚八点去游泳",
};
test("semantic decisions must cover candidates exactly once with verbatim evidence", () => {
  for (const decisions of [
    [],
    [conflict, conflict],
    [{ ...conflict, id: 2 }],
    [{ ...conflict, prior: "虚构内容" }],
    [{ ...conflict, observation: "明天上班" }],
    [{ ...conflict, key: "外部" }],
  ]) {
    assert.throws(() => verifyJudgment({ decisions }, text, prior));
  }
  assert.deepEqual(verifyJudgment({ decisions: [{ id: 0, relation: "uncertain" }] }, text, prior), {
    evidence: [],
    uncertain: ["训练"],
  });
});
test("semantic opt-in, bounded payload, evidence, propagation, and local fallback", async (t) => {
  const db = await createStore();
  const original = globalThis.fetch;
  const config = { model: process.env.MYMUSE_MEMORY_MODEL, key: process.env.MYMUSE_MEMORY_API_KEY };
  t.after(async () => {
    globalThis.fetch = original;
    if (config.model === undefined) delete process.env.MYMUSE_MEMORY_MODEL;
    else process.env.MYMUSE_MEMORY_MODEL = config.model;
    if (config.key === undefined) delete process.env.MYMUSE_MEMORY_API_KEY;
    else process.env.MYMUSE_MEMORY_API_KEY = config.key;
    await db.close();
  });
  const owner = "fixture";
  await remember(db, owner, {
    expected: 0,
    ...prior[0],
    evidence: "private-evidence",
    source: "private-source",
  });
  await remember(db, owner, { expected: 1, key: "装备", value: "准备泳衣", depends: ["训练"] });
  await remember(db, "elsewhere", { expected: 0, key: "另一个人", value: "private-owner" });
  process.env.MYMUSE_MEMORY_MODEL = "mock";
  process.env.MYMUSE_MEMORY_API_KEY = "test-only";
  let sent = 0,
    payload = "";
  globalThis.fetch = async (_, init) => {
    sent++;
    payload = String(init?.body);
    const old = JSON.parse(JSON.parse(payload).messages[1].content).prior as {
      id: number;
      key: string;
    }[];
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              decisions: old.map((p) =>
                p.key === "训练" ? { ...conflict, id: p.id } : { id: p.id, relation: "compatible" },
              ),
            }),
          },
        },
      ],
    });
  };
  const local = await suggest(db, owner, { text });
  assert.equal(sent, 0);
  assert.equal(local.semanticStatus, "off");
  const verdict = await suggest(db, owner, { text, semantic: true });
  assert.equal(sent, 1);
  assert.equal(verdict.semanticStatus, "verified");
  assert.doesNotMatch(payload, /private-|test-only/);
  assert.deepEqual(verdict.conflicts, ["训练"]);
  assert.deepEqual(verdict.affected, ["装备"]);
  assert.equal((await snapshot(db, owner)).revision, 2);
  await remember(db, owner, { expected: 2, key: "值班", value: text, suspends: verdict.conflicts });
  assert.ok((await snapshot(db, owner)).isSuspended("确认周三晚八点去游泳"));
  await remember(db, owner, { expected: 3, key: "出行", value: "骑车" });
  for (let i = 0; i < 10; i++)
    await remember(db, owner, { expected: i + 4, key: "额外" + i, value: "无关记录" });
  let size = 0;
  globalThis.fetch = async (_, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    size = input.prior.length;
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              decisions: input.prior.map(({ id }: { id: number }) => ({
                id,
                relation: "uncertain",
              })),
            }),
          },
        },
      ],
    });
  };
  const ambiguous = await suggest(db, owner, { text: "膝盖受伤", semantic: true });
  assert.equal(size, 8);
  assert.deepEqual(ambiguous.conflicts, []);
  assert.ok(ambiguous.uncertain.includes("出行"));
  globalThis.fetch = async () => Response.json({ choices: [] });
  const fallback = await suggest(db, owner, { text: "膝盖受伤", semantic: true });
  assert.equal(fallback.semanticStatus, "unavailable");
  assert.deepEqual(fallback.conflicts, ["出行"]);
});
test("the detector flags temporary regressions even when the final answer recovers", () => {
  const result = compareRounds([
    { a: true, b: false },
    { a: false, b: false },
    { a: true, b: true },
  ]);
  assert.equal(result.failed, 3);
  assert.deepEqual(result.regressions, [{ key: "a", first: 1, lastRecovered: true }]);
});
test("24 consolidation rounds preserve original context and delegated write behavior", async () => {
  const result = await replayMemory();
  assert.equal(result.checks, 175);
  assert.equal(result.passed, true, JSON.stringify(result));
});
