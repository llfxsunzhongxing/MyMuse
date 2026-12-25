import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { remember, snapshot, snapshotLimit } from "../apps/server/src/personal.ts";
import { directTerms, indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";
import { boundedCandidates, queryConstraints } from "../apps/server/src/pg-lookup.ts";
import { boundedQuery, vectorPlan } from "../apps/server/src/pg-memory.ts";
import { requestsDerivedMemory, suggest } from "../apps/server/src/suggest.ts";

test("vector access costs never enable large exact scans or unsafe probe settings", () => {
  assert.deepEqual(vectorPlan(141282, 142), { exact: true, probes: 96 });
  assert.equal(vectorPlan(141282, 2048).exact, true);
  assert.equal(vectorPlan(141282, 2049).exact, false);
  assert.equal(vectorPlan(-1, 100).exact, false);
  assert.equal(vectorPlan(1100, 900).exact, false);
  assert.equal(vectorPlan(2000000, NaN).exact, false);
  assert.equal(vectorPlan(2000000, 2049).probes, 48);
  assert.equal(vectorPlan(2000000, 2049, "32").probes, 32);
  assert.equal(vectorPlan(130000, 2049, "48; not an integer").probes, 96);
});

test("metadata constraints separate entity numbers from dates, amounts, and incidental statements", () => {
  assert.deepEqual(directTerms("PR-2024-97551 和 Foo@Example.org"), [
    "=pr-2024-97551",
    "=foo@example.org",
  ]);
  assert.equal(
    queryConstraints("把酒店预订相关的信息找出来，尤其是编号 HO-2026-87435").topic,
    "酒店预订",
  );
  assert(queryConstraints("机构7777在下周的安排").numbered);
  assert.equal(queryConstraints("项目2025年预算1000元").numbered, undefined);
  assert.equal(queryConstraints("出行依赖公交").dependencies, false);
  assert.equal(queryConstraints("2025-02-29 当天").day, undefined);
  assert.equal(queryConstraints("2024-02-29 当天").day, "2024-02-29");
  assert.equal(queryConstraints("查询 星光旅社 的记录，编号 BT-2023-14579。").topic, "星光旅社");
  assert.equal(queryConstraints("请查找编号 PR-2025-65031 对应的记录。").topic, undefined);
  assert.deepEqual(directTerms("ＡＢ-２０２５-００００９"), ["=ab-2025-00009"]);
});

test("a refusal to draw conclusions only scopes the immediate request", () => {
  for (const text of [
    "先别急着帮我下结论，核实原记录",
    "不要给我摘要",
    "暂时不用总结",
    "请勿推断",
    "请不要只看归纳",
  ]) {
    assert.equal(requestsDerivedMemory(text), false, text);
  }
  for (const text of [
    "给我总结一下",
    "不要改动，展示摘要",
    "不要摘要，给我结论",
    "不是不要总结",
    "别推测，查上游依赖",
    "不要只看原文，还要看归纳",
  ]) {
    assert.equal(requestsDerivedMemory(text), true, text);
  }
});

test("repeated consolidation keeps the named source ahead of its derivatives", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const key = "北城门店";
  await remember(db, "me", { expected: 0, key, value: "临时改为上午营业" });
  for (let i = 1; i <= 12; i++)
    await remember(db, "me", {
      expected: i,
      key: "分析." + i,
      value: "北城门店的最新安排是上午营业，仍需核实",
      layer: "conclusion",
      depends: [key],
    });
  const answer = await suggest(db, "me", { text: "北城门店的最新安排是什么？" });
  assert.equal(answer.related[0], key);
  for (const text of [
    "先别急着帮我下结论，想重新核实北城门店的有效记录。",
    "暂时不要给我摘要，北城门店的最新安排是什么？",
  ]) {
    const check = await suggest(db, "me", { text });
    assert.equal(check.related[0], key, text);
    assert.equal(check.fact, null);
  }
  const summary = await suggest(db, "me", { text: "请给我北城门店的最新安排摘要，仍需核实。" });
  assert.match(summary.related[0], /^分析\./u);
  const explicit = await suggest(db, "me", {
    text: "查找「北城门店的最新安排是上午营业，仍需核实」对应记录。",
  });
  assert.equal(explicit.literalStatus, "ambiguous");
  await remember(db, "me", { expected: 13, key, status: "retracted", value: "已撤回" });
  assert.equal((await suggest(db, "me", { text: "北城门店的最新安排是什么？" })).related.length, 0);
});
test("quoted fields in questions do not propose writes", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const answer = await suggest(db, "me", { text: "出差时间：周一下午，这个安排还有效吗？" });
  assert.equal(answer.fact, null);
  await remember(db, "me", { expected: 0, key: "甲", value: "骑车上班" });
  await remember(db, "me", { expected: 1, key: "病历", value: "李明暂时不能骑车，建议休息" });
  const quote = await suggest(db, "me", {
    text: "请查找「李明暂时不能骑车，建议休息」对应的记录。",
  });
  assert.deepEqual(quote.related, ["病历"]);
  assert.deepEqual(quote.conflicts, []);
  assert(
    (
      await suggest(db, "me", {
        text: "我腿受伤了，查找「李明暂时不能骑车，建议休息」对应的记录。",
      })
    ).conflicts.includes("甲"),
  );
  assert.equal((await suggest(db, "me", { text: "出差时间：周一下午" })).fact?.key, "出差时间");
});

test("bounded candidates recheck source, owner, scope, dependencies, retirement and pending changes even without the sidecar", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  let expected = 0;
  const add = async (key: string, value: string, fields: Record<string, unknown> = {}) => {
    const f = await remember(db, "a", { expected, key, value, ...fields });
    expected++;
    await db.query(
      "UPDATE memory_projection SET vector_model='fake',vector_revision=revision,search_terms=$2::text[] WHERE owner='a' AND agent_id='default' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value, f.businessId)],
    );
  };
  const candidates = async (text: string) =>
    (
      await boundedCandidates(db, "a", "default", text, undefined, async () => text)
    ).state.facts.map((f) => f.key);
  await add("仓库:明珠", "到店自取", { businessId: "ST-2023-56789", from: "2025-04-08T00:00:00Z" });
  await remember(db, "b", {
    key: "其他租户",
    value: "明珠",
    expected: 0,
    businessId: "ST-2023-56789",
  });
  await remember(db, "a", {
    agentId: "other",
    key: "另一个人",
    value: "明珠",
    expected: 0,
    businessId: "ST-2023-56789",
  });
  assert.deepEqual(await candidates("查询 明珠 的记录，编号 ST-2023-56789。"), ["仓库:明珠"]);
  assert.deepEqual(await candidates("查询 青云 的记录，编号 ST-2023-56789。"), []);
  assert.deepEqual(await candidates("2025-04-08 当天关于明珠的记录？"), ["仓库:明珠"]);
  assert.deepEqual(await candidates("2025-04-09 当天关于明珠的记录？"), []);
  assert.deepEqual(await candidates("ST-2023-56780"), []);
  assert.deepEqual(await candidates("请查询编号 ST-2023-56789 对应的记录。"), ["仓库:明珠"]);
  assert.deepEqual(await candidates("联系人9981在公司的活动"), []);
  await add("代号一", "银杏报到", { from: "2025-04-07T00:00:00Z" });
  assert.deepEqual(await candidates("2025-04-07 当天关于银杏的记录？"), ["代号一"]);
  await add("集合", "银杏报到", { depends: ["代号一"] });
  assert.deepEqual(await candidates("银杏依赖谁？"), ["集合", "代号一"]);
  await db.query("INSERT INTO memory_bootstrap_state(version) VALUES(1)");
  assert.deepEqual(await candidates("查询 明珠 的记录，编号 ST-2023-56789。"), []);
  await db.query("UPDATE memory_bootstrap_state SET complete=true");
  await add("跟进", "联系供货商", { depends: ["仓库:明珠"] });
  assert.deepEqual(await candidates("跟进依赖谁？"), ["跟进", "仓库:明珠"]);
  await remember(db, "a", {
    key: "仓库:明珠",
    expected: expected++,
    value: "新地址",
    businessId: "ST-2024-11456",
  });
  assert.deepEqual(await candidates("ST-2023-56789"), []);
  assert.deepEqual(await candidates("ST-2024-11456"), ["仓库:明珠"]);
  assert.deepEqual(await candidates("跟进依赖谁？"), []);
  await db.query(
    "UPDATE memory_projection SET next_boundary=now()-interval '1 minute' WHERE owner='a' AND agent_id='default' AND usable",
  );
  assert.deepEqual(await candidates("新地址"), []);
});

test("only ANN can truncate chunks before the version and fact filters", () => {
  const original = process.env.MYMUSE_PG_CANDIDATES;
  try {
    process.env.MYMUSE_PG_CANDIDATES = "64";
    const beforeJoin = (sql: string) => sql.slice(0, sql.indexOf("FROM pool JOIN"));
    assert.doesNotMatch(beforeJoin(boundedQuery(true)), /\bLIMIT\b/i);
    assert.match(boundedQuery(true), /GROUP BY pool\.revision[\s\S]+LIMIT 128/);
    assert.match(beforeJoin(boundedQuery(false)), /LIMIT 64\b/);
    assert.match(beforeJoin(boundedQuery(false, true)), /LIMIT 256\b/);
    process.env.MYMUSE_PG_CANDIDATES = "999999";
    assert.match(beforeJoin(boundedQuery(false)), /LIMIT 128\b/);
  } finally {
    if (original === undefined) delete process.env.MYMUSE_PG_CANDIDATES;
    else process.env.MYMUSE_PG_CANDIDATES = original;
  }
});

test("a high event revision with few live keys still allows complete and historical reads", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await remember(db, "sparse", { expected: 0, key: "meeting", value: "09:30" });
  const revision = snapshotLimit + 1;
  // Gaps can remain after erasure. Neither the watermark nor the number
  // of historical versions determines the cardinality of the snapshot.
  await db.query(
    `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
       SELECT owner,agent_id,$1::integer,fact_key,valid_time,known_at+interval '1 ms',
              data || jsonb_build_object('revision',$1::integer,'value','10:30')
         FROM personal_events WHERE owner='sparse' AND revision=1`,
    [revision],
  );
  const current = await snapshot(db, "sparse", "default");
  assert.equal(current.revision, revision);
  assert.deepEqual(
    current.facts.map((r) => r.value),
    ["10:30"],
  );
  const known = (
    await db.query<{ at: string }>(
      `SELECT to_char(known_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM personal_events WHERE owner='sparse' AND revision=1`,
    )
  ).rows[0].at;
  const historical = await snapshot(db, "sparse", "default", current.at, known);
  assert.deepEqual(
    historical.facts.map((r) => r.value),
    ["09:30"],
  );
});

test("a clause names an exact scoped key missed by both edge spans without widening evidence", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  const key = "青林展览馆";
  for (const [owner, agentId, value] of [
    ["me", "default", "周二下午闭馆"],
    ["me", "other", "另一个助手的私有信息"],
    ["someone", "default", "其他人的私有信息"],
  ]) {
    const f = await remember(db, owner, { agentId, expected: 0, key, value });
    await db.query(
      "UPDATE memory_projection SET vector_model='ready',vector_revision=revision,search_terms=$3::text[] WHERE owner=$1 AND agent_id=$2",
      [owner, agentId, indexTerms(pgLabel(f), f.value)],
    );
  }
  const lookup = async (text: string) =>
    (
      await boundedCandidates(db, "me", "default", text, undefined, async () => text)
    ).state.facts.map((f) => f.value);
  const question = "我在核实上周的待办，青林展览馆那边后来怎么说的？";
  assert.deepEqual(await lookup(question), ["周二下午闭馆"]);
  assert.deepEqual(await lookup("我还想知道。请问青林展览馆最终决定了什么？"), ["周二下午闭馆"]);
  assert.deepEqual(await lookup("我在核实上周的待办，青林展览馆那边编号 PR-2026-10023 呢？"), []);
  assert.deepEqual(await lookup("我在核实上周的待办，青林展览馆那边的上游依赖是什么？"), []);
  assert.deepEqual(await lookup("我在核实上周的待办，青林展览馆那边 2021-06-02 当天呢？"), []);
  await remember(db, "me", { expected: 1, key, value: "收回", status: "retracted" });
  assert.deepEqual(await lookup(question), []);
});
