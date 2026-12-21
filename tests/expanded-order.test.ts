import assert from "node:assert/strict";
import test from "node:test";
import { expandedOrder, weekdayAliases, relationAliases } from "../apps/server/src/memory-rank.ts";

test("calendar terms expand the intended weekdays only", () => {
  assert(weekdayAliases("双休日").includes("星期六"));
  assert(weekdayAliases("周末").includes("礼拜天"));
  assert(!weekdayAliases("星期日").includes("周六"));
  assert.deepEqual(weekdayAliases("下个月"), []);
});
test("maternal and paternal relatives do not share aliases", () => {
  assert.deepEqual(relationAliases("外祖母"), ["外婆", "姥姥", "外祖母"]);
  assert(!relationAliases("奶奶").includes("外婆"));
  assert(relationAliases("姥爷").includes("外祖父"));
  assert(!relationAliases("外祖父").includes("爷爷"));
});
test("expanded ordering only permutes candidates and respects concentrated evidence", () => {
  const top = ["课程", "通知", "库存", "摄影", "星期三钢琴课", "星期二钢琴课"].map((label) => ({
    label,
  }));
  const before = structuredClone(top);
  const order = expandedOrder(top, [top[4], top[5]], "周三钢琴");
  assert.equal(order[0], 4);
  assert.deepEqual([...order].sort(), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(top, before);
  assert.deepEqual(expandedOrder(top, [], "不存在"), [0, 1, 2, 3, 4, 5]);
});
