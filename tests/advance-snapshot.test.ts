import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { erase, previewErase } from "../apps/server/src/forget.ts";
import { denseOrder, rankLocal, revisionTerms } from "../apps/server/src/memory-rank.ts";
import { advanceSnapshot, remember, snapshot } from "../apps/server/src/personal.ts";

test("incremental current views equal full materialization, with immutable concurrent readers", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "reader",
    agent = "default";
  const read = () => snapshot(db, owner, agent, undefined, undefined, true);
  await remember(db, owner, { key: "证明", value: "有效", expected: 0 });
  await remember(db, owner, { key: "申请", value: "提交", depends: ["证明"], expected: 1 });
  await remember(db, owner, { key: "跟进", value: "确认办理结果", depends: ["申请"], expected: 2 });
  const prior = await read();
  const saved = structuredClone(prior.facts);
  await remember(db, owner, { key: "证明", value: "过期", expected: 3, status: "retracted" });
  await remember(db, owner, { key: "出门", value: "散步", expected: 4 });
  await remember(db, owner, { key: "出门", value: "步行", expected: 5 });
  const delta = await advanceSnapshot(db, owner, agent, prior);
  assert(delta);
  const full = await read();
  assert.deepEqual(delta.facts, full.facts);
  assert.equal(delta.stamp, full.stamp);
  assert.deepEqual(prior.facts, saved);
  assert.deepEqual(delta.facts.find((f) => f.key === "跟进")?.blocked, ["申请"]);
  assert.equal(await advanceSnapshot(db, "other", agent, prior), undefined);
  assert.equal(await advanceSnapshot(db, owner, "other", prior), undefined);
  const old = await snapshot(db, owner, agent, prior.at, undefined, true);
  assert(old.instant);
  assert.equal(await advanceSnapshot(db, owner, agent, old), undefined);
  await remember(db, owner, { key: "送达邮箱", value: "next@example.org", expected: 6 });
  assert.equal(await advanceSnapshot(db, owner, agent, delta), undefined);
  const before = await read();
  await remember(db, owner, {
    key: "变更",
    value: "未来计划",
    expected: 7,
    from: "2099-01-01T00:00:00Z",
  });
  assert.equal(await advanceSnapshot(db, owner, agent, before), undefined);
  const after = await read();
  const plan = await previewErase(db, owner, agent, "证明");
  await erase(db, owner, agent, "证明", plan.version);
  assert.equal(await advanceSnapshot(db, owner, agent, after), undefined);
  assert(!(await read()).facts.some((f) => ["申请", "跟进", "证明"].includes(f.key)));
});

test("immutable posting deltas exclude retired positions and recompute scoped IDF", () => {
  const base = Array.from({ length: 500 }, (_, i) => ({
    revision: i + 1,
    label: i === 0 ? "已撤回 独有词" : "原文 备用词 AB-23 " + i,
    score: 0,
  }));
  const initial = revisionTerms(base);
  assert(initial);
  const changed = [{ revision: 501, label: "新增 专用词", score: 0 }, ...base.slice(2).reverse()];
  const overlay = revisionTerms(changed, initial.base);
  assert(overlay);
  assert.equal(overlay.base, initial.base);
  assert.equal(overlay.get("撤回"), undefined);
  assert.equal(initial.get("撤回"), 0);
  for (const query of ["新增 专用词 原文 AB23", "原文 备用词 99", "已撤回", "独有词 专用词"]) {
    const actual = structuredClone(changed),
      expected = structuredClone(changed);
    const density = new Float64Array(actual.length);
    const fullDensity = new Float64Array(actual.length);
    rankLocal(query, actual, overlay, true, density);
    rankLocal(query, expected, revisionTerms(expected), true, fullDensity);
    assert.deepEqual(density, fullDensity);
    assert.deepEqual(actual, expected);
  }
  assert.notEqual(revisionTerms(changed.slice(0, 5), initial.base)?.base, initial.base);
});

test("coverage values match scanning, and weak lexical evidence has a separate threshold", () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({
    label: i === 9 ? "放假 维修 凭据" : "放假 维修 " + "重复内容".repeat(24),
    revision: i + 1,
    score: 0,
  }));
  const direct = new Float64Array(rows.length);
  const packed = new Float64Array(rows.length);
  const query = "维修 凭据 放假";
  rankLocal(query, structuredClone(rows), undefined, true, direct);
  rankLocal(query, rows, revisionTerms(rows), true, packed);
  for (const [i, score] of direct.entries()) assert(Math.abs(score - packed[i]) < 1e-10);
  assert.equal([...denseOrder(packed, Number.EPSILON)][0], 9);
  assert.deepEqual([...denseOrder([0.18, 0.42, 0])], [1]);
  assert.deepEqual([...denseOrder([0.18, 0.42, 0], Number.EPSILON)], [1, 0]);
});
