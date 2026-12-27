import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeMemory, pendingArgument } from "../apps/server/src/memory-judge.ts";

test("an undecided physical choice is a branch, a confirmed or unrelated action is not", () => {
  for (const phrase of [
    "从两种票中抽一张，没选定",
    "两支笔里挑出一支，还没决定",
    "设备任取一台，尚未确定",
  ]) {
    assert(pendingArgument(phrase));
  }
  for (const phrase of [
    "从两张里抽一张，已经决定",
    "已选定，就用过期票",
    "我抽了一张纸巾",
    "办公室还没打扫",
  ]) {
    assert(!pendingArgument(phrase));
  }
});

test("numbered optional evidence must stay a complete pair bound to the right candidate", async (t) => {
  const before = [process.env.MYMUSE_MEMORY_MODEL, process.env.MYMUSE_MEMORY_API_KEY];
  t.after(() => {
    for (const [i, k] of ["MYMUSE_MEMORY_MODEL", "MYMUSE_MEMORY_API_KEY"].entries()) {
      if (before[i] === undefined) delete process.env[k];
      else process.env[k] = before[i];
    }
  });
  process.env.MYMUSE_MEMORY_MODEL = "local";
  process.env.MYMUSE_MEMORY_API_KEY = "local";
  const prior = [
    { key: "通勤", value: "我每天都走这条步道" },
    { key: "笔记", value: "每周写读书心得" },
  ];
  const short = "施工围挡使步道可能无法通行";
  const long = short + "。".repeat(125);
  async function classify(pair: Record<string, unknown>, observation = short) {
    let attempts = 0;
    const result = await judgeMemory(observation, prior, async (_target, init) => {
      attempts++;
      const request = JSON.parse(String(init?.body));
      const msg = JSON.parse(request.messages[1].content);
      if (attempts > 1 || observation === long) {
        assert.equal(msg.quotes.observation.o0, short);
        assert.equal(msg.prior[0].topic, prior[0].key);
        assert(!("key" in msg.prior[0]));
      } else assert(!msg.quotes);
      const a =
        attempts === 1 && observation === short
          ? { observation: "不支持的引文", prior: "每周写读书心得" }
          : pair;
      const content = JSON.stringify({
        decisions: [
          { id: 0, relation: "uncertain", ...a },
          { id: 1, relation: "compatible" },
        ],
      });
      return Response.json({ choices: [{ message: { content } }] });
    });
    return { attempts, result };
  }
  for (const s of [short, long]) {
    const { result, attempts } = await classify({ observation: "o0", prior: "v0.0" }, s);
    assert.equal(attempts, s === short ? 2 : 1);
    assert.deepEqual(result, { uncertain: ["通勤"], evidence: [] });
  }
  for (const bad of [
    { observation: "o0" },
    { prior: "v0.0" },
    { observation: "o0", prior: "v1.0" },
    { observation: "o0", prior: "__proto__" },
    { observation: "o0", prior: prior[0].key },
    { observation: "o9", prior: "v0.0" },
    { observation: "o0", prior: "v0.0", reason: "unknown" },
  ]) {
    const { result, attempts } = await classify(bad);
    assert.equal(result, undefined);
    assert.equal(attempts, 2);
  }
});
