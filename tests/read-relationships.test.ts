import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fact } from "../apps/server/src/personal.ts";
import { orderedRoots } from "../apps/server/src/pg-lookup.ts";
import { readConstraints } from "../apps/server/src/read-constraints.ts";
import { semanticTies } from "../apps/server/src/read-order.ts";

test("resolve anchored calendar relations across month, year and leap boundaries", () => {
  for (const [date, expected] of [
    ["2024-03-01前一天", "2024-02-29"],
    ["2025年12月31日的次日", "2026-01-01"],
    ["2026-03-01前第2天", "2026-02-27"],
    ["2026-01-31后一天", "2026-02-01"],
  ]) {
    const q = readConstraints(date + "关于出差的记录是什么？");
    assert.equal(q.day, expected);
    assert.equal(q.topic, "出差");
    assert.equal(q.detail, "");
  }
  assert.equal(readConstraints("2025-02-29次日关于报销的记录").issue, "date");
  assert.equal(
    readConstraints("2024-02-29次日关于报销的记录", { day: "2024-03-02" }).issue,
    "conflict",
  );
  assert.equal(readConstraints("查询2026-05-01前3天的记录").day, undefined);
  assert.equal(readConstraints("查找「2026-03-01次日关于出差的记录」对应的原文").day, undefined);
});

test("semantic reordering is bounded to retrieved revisions and uses actual evidence", () => {
  const rows = Array.from({ length: 10 }, (_, n) => ({
    value: "出差安排",
    layer: "fact",
    revision: n,
    known: new Date(Date.UTC(2026, 2, n + 1)).toISOString(),
  }));
  const map = semanticTies(
    rows,
    new Map([
      [30, 1],
      [4, 0.9],
      [6, 0.32],
    ]),
    "出差",
    true,
  );
  assert(!map.has(30));
  assert(map.get(4)! > map.get(1)!);
  assert(map.get(9)! > map.get(1)!);
  assert.equal(map.get(6), map.get(1));
});

test("topical lineage requires matching source versions", () => {
  const roots = Array.from(
    { length: 6 },
    (_, i) =>
      ({
        revision: 10 + i,
        key: "工作:交付:" + i,
        from: "2026-01-0" + (i + 1),
        known: "2026-01-0" + (i + 1),
        depends: [{ key: i === 2 ? "交付" : "其他", revision: i + 1 }],
      }) as Fact,
  );
  const evidence = new Map(
    roots.map((r, i) => [i + 1, { key: r.depends[0].key, known: r.known } as Fact]),
  );
  assert(orderedRoots(roots, "交付", evidence).slice(0, 4).includes(roots[2]));
  evidence.delete(3);
  assert(!orderedRoots(roots, "交付", evidence).slice(0, 3).includes(roots[2]));
});
