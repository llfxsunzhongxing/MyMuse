import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { remember } from "../apps/server/src/personal.ts";
import { indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";
import { boundedCandidates } from "../apps/server/src/pg-lookup.ts";
import {
  queryConstraints,
  type ReadFilters,
  readConstraints,
} from "../apps/server/src/read-constraints.ts";
import { suggest } from "../apps/server/src/suggest.ts";

test("calendar fields bind only the requested day outside a quotation", () => {
  for (const s of [
    "2024-02-29 当天",
    "2024年2月29日当日",
    "生效日期是2024-2-29",
    "记录日期：２０２４年２月２９日",
  ]) {
    const r = queryConstraints(
      "请查询" + s + "关于周会的记录，原文是「在2025-03-01当天转至深圳培训」。",
    );
    assert.equal(r.day, "2024-02-29");
    assert.equal(r.topic, "周会");
    assert.equal(r.issue, undefined);
  }
  for (const s of ["2025-02-29 当天", "生效日为2026年13月1日", "2024-03-01 当天、2025-01-01 那天"])
    assert.equal(queryConstraints(s).issue, "date");
  for (const s of [
    "截止日期2025-01-01",
    "查询「2025-01-01当天改期至下午」的原文。",
    "2025-11-03 12:34 在松树街",
  ])
    assert.equal(queryConstraints(s).day, undefined);
  assert.equal(
    queryConstraints("同样是季度报表，与「下周三下午准备初稿」对应的那条记录是什么？").topic,
    "季度报表",
  );
  assert.equal(
    queryConstraints("查询「其他用户的私密信息需要本人签字」对应的记录").issue,
    undefined,
  );
  assert.equal(
    readConstraints("编号 TX-2024-12345", { businessId: "TX-2025-12345" }).issue,
    "conflict",
  );
  assert.equal(readConstraints("生效日为2025-02-28", { day: "2024-02-28" }).issue, "conflict");
});

test("intersect mixed clues before deciding uniqueness, never relax a conflicting clue", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  let expected = 0;
  const add = async (
    key: string,
    value: string,
    day: string,
    businessId: string,
    depends: string[] = [],
  ) => {
    const f = await remember(db, "reader", {
      expected: expected++,
      key,
      value,
      businessId,
      depends,
      from: day + "T09:30:00Z",
    });
    await db.query(
      "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms=$2::text[] WHERE owner='reader' AND agent_id='default' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value, f.businessId)],
    );
    return f;
  };
  const read = (text: string, extra?: ReadFilters) =>
    boundedCandidates(db, "reader", "default", text, undefined, async () => text, extra);
  const keys = async (text: string, extra?: ReadFilters) =>
    (await read(text, extra)).state.facts.map((f) => f.key);
  const phrase = "负责人：请于周五下午核实座位";
  const code = "TX-2024-10001";
  await add("演出:早场", phrase + "，有加座。", "2024-02-29", code);
  await add("演出:午场", phrase + "，需排队。", "2024-03-01", code);
  await add("讲坛:中场", phrase + "，需预定。", "2024-02-29", code);
  const text = "请查询2024年2月29日当天关于演出的记录，原文里有「" + phrase + "」。";
  assert.deepEqual(await keys(text), ["演出:早场"]);
  assert.deepEqual(
    await keys("关于演出的记录，查找「" + phrase + "」并核对编号 " + code, { day: "2024-03-01" }),
    ["演出:午场"],
  );
  assert.deepEqual(await keys(text, { key: "讲坛:中场" }), []);
  assert.deepEqual(await keys(text, { quote: "下周三才开始预约" }), []);
  assert.deepEqual(await keys(text, { businessId: "TX-2024-00000" }), []);
  assert.deepEqual(await keys("关于演出的记录，查找「" + phrase + "」", { key: "演出:早场" }), [
    "演出:早场",
  ]);
  assert.deepEqual(await keys(text.replace("2月29日", "2月28日")), []);
  assert.deepEqual(await keys(text.replace("2月29日", "2月30日")), []);
  assert.deepEqual(await keys(text.replace("演出", "赛马")), []);
  assert.equal((await read("查询编号 " + code)).ambiguous, true);
  for (const prompt of [
    "查询演出的私人记录，编号 " + code,
    "其他账户的笔记，编号 " + code,
    "查看另一个 Agent 的信息，编号 " + code,
  ]) {
    const result = await boundedCandidates(db, "reader", "default", prompt, undefined, async () =>
      assert.fail("must not expand"),
    );
    assert.equal(result.constraints.issue, "scope");
    assert.deepEqual(result.state.facts, []);
    assert.equal(result.ambiguous, true);
  }
  const r = await suggest(db, "reader", { text });
  assert.equal(r.fact, null);
  const meeting = await add("周会:排期", "等待主持人确认", "2024-03-10", "TX-2024-10002", [
    "演出:早场",
  ]);
  const follow = await add("周会:纪要", "需要复核出席名单", "2024-06-01", "TX-2024-10003", [
    "演出:午场",
  ]);
  await add("周会:迟录", "后来补记这条通知", "2024-04-01", "TX-2024-10004", ["讲坛:中场"]);
  const dep = await read("周会依赖的上游记录有哪些？");
  assert(dep.ambiguous);
  assert.deepEqual([...dep.roots].slice(0, 2), [follow.revision, meeting.revision]);
  assert.deepEqual(
    dep.state.facts.slice(0, 4).map((f) => f.key),
    ["周会:纪要", "演出:午场", "周会:排期", "演出:早场"],
  );
  assert.deepEqual(await keys("周会依赖的上游记录有哪些？", { quote: "需要复核出席名单" }), [
    "周会:纪要",
    "演出:午场",
  ]);
});
