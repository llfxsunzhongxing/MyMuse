import assert from "node:assert/strict";
import { test } from "node:test";
import { dayShortlist, idChoices } from "../apps/server/src/read-order.ts";

test("keep equal-day versions selectable but reserve room for a distinct observation", () => {
  const one = { value: "明早十点和同事在会议室讨论招标文件；附件一", score: 9 };
  const rows = [
    one,
    ...Array.from({ length: 7 }, (_, i) => ({ ...one, value: one.value + i })),
    { value: "更改午餐预约", score: 9 },
  ];
  const result = dayShortlist(rows, () => true);
  assert.equal(result.length, 8);
  assert(result.includes(rows[8]));
  rows[8].score = 8;
  assert(!dayShortlist(rows, () => true).includes(rows[8]));
  assert.equal(dayShortlist(rows.slice(0, 3), () => true).length, 3);
});
test("semantic signals cannot evict a more informative daily preview", () => {
  const brief = { value: "已调整", score: 1 };
  const detail = { value: "下午三点在一层大厅等候", score: 1 };
  const other = { value: "下午三点在二层大厅等候", score: 1 };
  assert.deepEqual(
    dayShortlist(
      [brief, detail, other],
      () => true,
      (r) => (r === brief ? 10 : r === other ? 2 : 1),
    ),
    [other, detail, brief],
  );
});
test("a goal can break a close ID choice without suppressing richer or qualified evidence", () => {
  const goal = { value: "五号去公司开会确认", goal: true };
  const other = { value: "本周四行程已经确定", goal: false };
  const longer = { value: "本周四下午两点半到服务中心换领通行证", goal: false };
  const items = [other, goal, longer];
  idChoices("查编号 AA-2027-00001", "aa-2027-00001", items, (r) => r.goal);
  assert.deepEqual(items, [longer, goal, other]);
  const qualified = [other, goal];
  idChoices("查编号 AA-2027-00001 的日期", "aa-2027-00001", qualified, (r) => r.goal);
  assert.deepEqual(qualified, [other, goal]);
});

test("ID-only discovery ignores repetition and leaves qualified questions alone", () => {
  const a = { value: "SC-2026-39180".repeat(8) },
    b = { value: "出行申请由王敏审核，原始文件在财务处" };
  const list = [a, b];
  idChoices("请查找编号 SC-2026-39180 对应的记录。", "sc-2026-39180", list);
  assert.deepEqual(list, [b, a]);
  const qualified = [a, b];
  idChoices("查询王敏的编号 SC-2026-39180", "sc-2026-39180", qualified);
  assert.deepEqual(qualified, [a, b]);
});
