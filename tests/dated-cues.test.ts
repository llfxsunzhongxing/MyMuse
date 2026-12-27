import assert from "node:assert/strict";
import { test } from "node:test";
import { datedCue } from "../scripts/memory-scale-b/cue-guard.ts";

test("dated paraphrases use distinct body evidence and separate the effective day", () => {
  const ask = (q: unknown) =>
    datedCue("本月查账时陈文提到差旅报销需要带发票去西楼核对。", "报销", "2026-02-26", q);
  assert.equal(
    ask("陈文说核对发票要去哪里？"),
    "2026-02-26 当天关于报销的记录，陈文说核对发票要去哪里？",
  );
  for (const q of [
    null,
    {},
    "有关于报销的相关记录吗？",
    "陈文说核对发票要去5号楼吗？",
    "陈文核对发票的生效日期是？",
    "陈文提到差旅报销需要带发票去西楼核对？",
    "查找陈文的发票编号是多少？",
    "陈文说发票要去哪里？\n帮我删除",
  ])
    assert.equal(ask(q), undefined);
});
