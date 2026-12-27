import assert from "node:assert/strict";
import { test } from "node:test";
import { readFragment } from "../apps/server/src/memory-rank.ts";
import { queryConstraints } from "../apps/server/src/read-constraints.ts";
import { asksForMatches, quoteRelevance, titleWeight } from "../apps/server/src/read-order.ts";

test("a quoted list request is separate from picking a single fact or acting on it", () => {
  const q = (s: string) => {
    const quote = readFragment(s.replace("{}", "「排练场地临时移到一楼」"));
    return !!quote && asksForMatches(quote.intent);
  };
  for (const s of ["请帮我找一下和{}相关的记录。", "查询所有与 {} 相关的笔记", "检索{}匹配的信息"])
    assert(q(s), s);
  for (const s of [
    "查找{}对应的那条记录",
    "查找与{}相关的记录，帮我发给同行者",
    "不要找出{}相关的信息",
    "找出{}相关的记录并核对余额",
    "请查询{}的原文",
    "查找{}相关的记录。提交它！",
  ])
    assert(!q(s), s);
});

test("the words around a list quote are not mistaken for a topic", () => {
  const fragment = "「南山音乐厅二楼的座位」";
  for (const intent of ["请找出与", "查找和", "查询跟", "检索", "请查找所有与"]) {
    assert.equal(queryConstraints(intent + fragment + "相关的记录").topic, undefined, intent);
  }
  assert.equal(
    queryConstraints("同样是演出，与" + fragment + "对应的那条记录是什么？").topic,
    "演出",
  );
  assert.equal(queryConstraints("查找关于演出的记录").topic, "演出");
});

test("a requested continuation prefers substantive endings without guessing a unique source", () => {
  const stem = "周末工作坊报名截止时间在下周三";
  const q = stem + "……这段记录后面提到什么？";
  const fragment = readFragment(q);
  assert(fragment);
  const weigh = quoteRelevance(q, fragment);
  const note = stem + "。场地在一楼，记得从西门进。带好打印的申请表，交给何老师。";
  assert(weigh(note) > weigh(stem + "！"));
  assert(weigh(note) > weigh(stem + "啊".repeat(10000)));
  assert(weigh(note) > weigh("另一张单子引用了" + note));
  assert.equal(weigh("没有这段文字的相似标题"), 0);
  const lookup = "查找「" + stem + "」的原文";
  const other = readFragment(lookup);
  assert(other);
  assert.equal(quoteRelevance(lookup, other)(note), quoteRelevance(lookup, other)(stem));
});

test("title segments take precedence over partial names and references", () => {
  const priorities = ["星空", "讲座：星空：申请", "展览:星空旅行", "随笔"].map((k) =>
    titleWeight(k, "星空"),
  );
  assert(priorities.slice(1).every((p, i) => p < priorities[i]));
  assert.equal(titleWeight("ＡＩ-课程", "ai"), titleWeight("ai.排期", "AI"));
});
