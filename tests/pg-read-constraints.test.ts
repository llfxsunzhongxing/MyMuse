import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { boundedReadTurn } from "../apps/server/src/engine/read-dialogue.ts";
import { literalLookup, readFragment } from "../apps/server/src/memory-rank.ts";
import { remember } from "../apps/server/src/personal.ts";
import { indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";
import { boundedCandidates } from "../apps/server/src/pg-lookup.ts";
import {
  queryConstraints,
  type ReadFilters,
  readConstraints,
} from "../apps/server/src/read-constraints.ts";
import { suggest } from "../apps/server/src/suggest.ts";

test("a metadata day is not counted again as a clue in the body", () => {
  const prefix = "2025-04-21 当天关于报销的记录";
  assert.equal(readConstraints(prefix + "是什么？").detail, "");
  assert.equal(readConstraints(prefix + "，西楼的发票交给谁？").detail, "西楼的发票交给谁?");
  assert.equal(readConstraints(prefix + "，2025-04-23 交了300元").detail, "2025-04-23 交了300元");
  assert.equal(readConstraints("西楼" + prefix).detail, undefined);
  assert.equal(readConstraints(prefix, { key: "报销" }).detail, undefined);
});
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
  // A clipped reference is part of the quote, not the record's own ID.
  // The index merges "AB-2026" into one token. Never demand a standalone "ab".
  for (const [i, separator] of ["-", "_", " "].entries()) {
    const phrase = "登记凭据引用档案 AB" + separator;
    const name = "资料:清单" + i;
    const day = "2024-03-0" + (i + 2);
    await add(name, phrase + "2026-58321 已在本周送达", day, "XY-2025-1234" + i);
    for (const suffix of ["", "2", "202"]) {
      const q = "查询「" + phrase + suffix + "」的原文";
      assert.deepEqual(await keys(q, { day }), [name]);
    }
    assert.deepEqual(await keys("查询「" + phrase + "3」的原文", { day }), []);
  }
  assert.deepEqual(await keys("查询「登记凭据引用档案 AB-20」的原文"), ["资料:清单0"]);
  assert.deepEqual(await keys("查询「登记凭据引用档案 AB-2026-58322」的原文"), []);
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

test("past changes in a truncated read do not mask active change instructions", async (t) => {
  const suffix = "……这段记录结尾写了什么？";
  const known = [
    "展厅开放时间已更新，访客改从西门入场",
    "来信确认首场不再开放，改为视频",
    "会展服务的变更说明交至前台",
    "之前才知道余款已被撤回，暂缓申请",
    "手册里的流程说明：变更须书面确认，编号 TX-2",
    "会场的预约规则，取消需本人到场核实",
  ];
  for (const s of known) {
    const query = s + suffix;
    assert.equal(literalLookup(query), undefined);
    assert(readFragment(query)?.(s + "。另附通知"));
  }
  for (const raw of [
    "删除旧的晚场通知",
    "变更需求清单里的地址",
    "收到流程说明：变更需要复核，然后帮我撤回申请",
    "收到流程说明：变更需提交的材料清单",
    "请更新周二会议的通知",
    "把原来的出发地点改为西门",
    "会议已取消，然后删除申请记录",
    "已收到通知，请把时间改为下午",
    "收货地址改为松石大街29号",
    "这套计划不要用于接下来的安排",
  ]) {
    assert.equal(readFragment(raw + suffix), undefined);
  }
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  for (const [i, value] of [
    known[0] + "。附名册",
    known[0].replace("西门", "南门") + "。附时间表",
  ].entries()) {
    const f = await remember(db, "r", { key: "展览:" + i, value, expected: i });
    await db.query(
      "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms=$2::text[] WHERE owner='r' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value)],
    );
  }
  const result = await boundedCandidates(
    db,
    "r",
    "default",
    known[0] + suffix,
    undefined,
    async () => assert.fail("quoted evidence must not be expanded"),
  );
  assert.deepEqual(
    result.state.facts.map((f) => f.key),
    ["展览:0"],
  );
});

test("do not let a clipped span hide a second complete numeric suffix past the term cap", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  // Both the first and last fact end on the 29th, with 70 other rows in
  // the same month. This is a date quoted from the body, not the effective day.
  const fragment = "场地申请材料递交时间为2024-02-";
  async function append(i: number) {
    const date = i === 0 || i === 71 ? "2016-02-29" : "2020-02-29";
    const value =
      date +
      "的座位申请 AB-2024-85216。" +
      fragment +
      (i === 0 || i === 71 ? "29" : "12") +
      "，入场方式" +
      i +
      "。设备签收编号 DZ-2025-" +
      (i === 0 ? "73896" : i === 71 ? "49112" : i === 128 ? "49117" : "65000") +
      "，采购金额为每辆" +
      (i === 0 ? "8577" : "9125");
    const f = await remember(db, "many", {
      key: "场地:" + i,
      value,
      expected: i,
      from: i === 71 ? "2024-04-12T11:00:00Z" : "2024-04-11T12:00:00Z",
    });
    await db.query(
      "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms=$2::text[] WHERE owner='many' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value)],
    );
  }
  for (let i = 0; i < 72; i++) await append(i);
  const lookup = (suffix: string, extra?: ReadFilters) => {
    const query = "查询「" + fragment + suffix + "」的原文";
    return boundedCandidates(db, "many", "default", query, undefined, async () => query, extra);
  };
  const all = await lookup("29");
  assert.equal(all.ambiguous, true);
  assert.deepEqual(all.state.facts.map((f) => f.key).sort(), ["场地:0", "场地:71"]);
  assert.deepEqual(
    (await lookup("29", { day: "2024-04-11" })).state.facts.map((f) => f.key),
    ["场地:0"],
  );
  assert.equal((await lookup("28")).state.facts.length, 0);
  const clipped = "查询「2016-02-29的座位申请 AB-2」的原文";
  const leading = await boundedCandidates(
    db,
    "many",
    "default",
    clipped,
    undefined,
    async () => clipped,
  );
  assert.deepEqual(leading.state.facts.map((f) => f.key).sort(), ["场地:0", "场地:71"]);
  // Do not require the partial digit as a token. It belongs to "12".
  assert.equal((await lookup("1")).ambiguous, true);
  // At exactly the cap the one fully matching fragment is defensible.
  // The extra row makes this a partial view even though just one is visible.
  for (let i = 72; i < 128; i++) await append(i);
  const ending = "29，入场方式0";
  const atBudget = await lookup(ending);
  assert.equal(atBudget.ambiguous, false);
  assert.equal(atBudget.state.facts.length, 1);
  await append(128);
  const overflow = await lookup(ending);
  assert.equal(overflow.ambiguous, true);
  assert.equal(overflow.state.facts.length, 1);
  const find = (span: string) => {
    const query = "查询「" + span + "」的原文";
    return boundedCandidates(db, "many", "default", query, undefined, async () => query);
  };
  // A numeric prefix may narrow index metadata; it cannot prove a match.
  const invoice = "设备签收编号 DZ-2025-";
  const single = await find(invoice + "７３８");
  assert.equal(single.quoteLimited, false);
  assert.equal(single.ambiguous, false);
  assert.deepEqual(
    single.state.facts.map((f) => f.key),
    ["场地:0"],
  );
  const both = await find(invoice + "491");
  assert.equal(both.quoteLimited, false);
  assert.equal(both.ambiguous, true);
  assert.deepEqual(both.state.facts.map((f) => f.key).sort(), ["场地:128", "场地:71"]);
  // The amount is a different token elsewhere in the label.
  assert.deepEqual((await find(invoice + "857")).state.facts, []);
  assert.deepEqual(
    (await find("采购金额为每辆857")).state.facts.map((f) => f.key),
    ["场地:0"],
  );
  // "DZ-202" belongs to a joined token. A numeric index lookup is unsafe.
  assert.equal((await find("设备签收编号 DZ-202")).quoteLimited, true);
  const sign = new Uint8Array(32);
  const msg = {
    role: "user" as const,
    id: "1",
    content: "查询「" + fragment + "29，入场方式9」的原文",
  };
  const menu = await boundedReadTurn(db, "many", "default", "lookup", [msg], undefined, sign);
  assert.match(menu.messageId, /^mread1\./);
  assert.match(menu.reply, /请单独回复.*补充日期/);
  assert.doesNotMatch(menu.reply, /查看记录「|复制|第一条/);
  const narrow = await boundedReadTurn(
    db,
    "many",
    "default",
    "lookup",
    [
      msg,
      { role: "assistant", id: menu.messageId, content: menu.reply },
      { role: "user", id: "3", content: "补充日期 2024-04-12" },
    ],
    undefined,
    sign,
  );
  assert.match(narrow.reply, /没有足够的当前依据/);
  assert.doesNotMatch(narrow.reply, /场地:71/);
  const keys = ["MYMUSE_RETRIEVAL_BACKEND", "MYMUSE_PG_BOUNDED", "MYMUSE_RETRIEVAL_DISABLED"];
  const before = keys.map((k) => process.env[k]);
  try {
    process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
    process.env.MYMUSE_PG_BOUNDED = "on";
    delete process.env.MYMUSE_RETRIEVAL_DISABLED;
    const one = await suggest(db, "many", { text: "查询「" + fragment + ending + "」的原文" });
    assert.deepEqual(one.related, []);
    assert.deepEqual(one.uncertain, ["场地:0"]);
    assert.equal(one.retrieval?.clarificationRequired, true);
  } finally {
    keys.forEach((k, i) => {
      if (before[i] === undefined) delete process.env[k];
      else process.env[k] = before[i];
    });
  }
  // Seed only extra index entries, keeping the 129 real events above.
  async function pad(start: number, end: number) {
    await db.query(
      `INSERT INTO memory_projection(owner, agent_id, fact_key,revision,status,layer,
      valid_from,known_at,source,usable,content_hash,vector_model,vector_revision,search_terms)
      SELECT owner,agent_id,'padding:'||n,n,status,layer,valid_from,known_at,source,true,content_hash,
        vector_model,n,search_terms FROM memory_projection CROSS JOIN generate_series($1::int,$2::int) n
      WHERE owner='many' AND fact_key='场地:1'`,
      [start, end],
    );
  }
  await pad(130, 512);
  assert.equal((await find(invoice + "738")).quoteLimited, false);
  assert.equal((await find(invoice + "650")).quoteLimited, true);
  // An unpublished entry in scope keeps the overflow conservative.
  await db.query(
    "UPDATE memory_projection SET vector_model=NULL WHERE owner='many' AND revision=512",
  );
  assert.equal((await find(invoice + "738")).quoteLimited, true);
  await db.query(
    "UPDATE memory_projection SET owner='elsewhere' WHERE owner='many' AND revision=512",
  );
  assert.equal((await find(invoice + "738")).quoteLimited, false);
  await pad(512, 513);
  assert.equal((await find(invoice + "738")).quoteLimited, true);

  const list = (digits: string) => {
    const query = "请找出与「" + invoice + digits + "」相关的记录";
    return boundedCandidates(db, "many", "default", query, undefined, async () => query);
  };
  const partial = await list("４９");
  assert.equal(partial.quoteLimited, false);
  assert.equal(partial.ambiguous, true);
  assert.equal(partial.constraints.businessId, undefined);
  assert.deepEqual(partial.state.facts.map((f) => f.key).sort(), ["场地:128", "场地:71"]);
  assert.equal((await list("7389")).ambiguous, false);
  assert.equal((await list("7")).quoteLimited, true);
  await pad(514, 4096);
  assert.equal((await list("7389")).quoteLimited, false);
  await pad(4097, 4097);
  const truncated = await list("7389");
  assert.equal(truncated.quoteLimited, true);
  assert.equal(truncated.ambiguous, true);
});

test("a reported reassignment is verbatim evidence only for a read, never a loose suggestion", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  const prefix = "会务：签到地点改为翠竹厅，由值班员登记，时段九点";
  const ending = "……那份笔记的后半段还说了什么？";
  const prompt = prefix + ending;
  for (const [i, value] of [
    prefix + "。记得带资料。",
    prefix.replace("九点", "十点") + "。不要开车。",
    prefix.replace("值班员", "负责人") + "。记得带证件。",
  ].entries()) {
    const f = await remember(db, "delegate", { expected: i, key: "会务:" + i, value });
    await db.query(
      "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms=$2::text[] WHERE owner='delegate' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value)],
    );
  }
  const turn = (content: string) =>
    boundedReadTurn(
      db,
      "delegate",
      "default",
      "read",
      [{ role: "user", id: "q", content }],
      undefined,
      new Uint8Array(32),
    );
  const answer = await turn(prompt);
  assert.match(answer.reply, /记得带资料/);
  assert.doesNotMatch(answer.reply, /不要开车|记得带证件|会务:[12]/);
  assert(!literalLookup(prompt));
  assert(readFragment(prompt)?.(prefix));
  assert(!readFragment(prefix));
  assert(!readFragment(prompt + "继续通知参会人"));
  const appended = await turn(prompt + "，把安排发给大家。");
  assert.match(appended.reply, /原文/);
  assert.doesNotMatch(appended.reply, /会务:|记得带/);
  const unknown = await turn(prompt.replace("九点", "八点"));
  assert.doesNotMatch(unknown.reply, /会务:|记得带/);
});
test("a clipped instruction cannot degrade to loose disclosure in a read-only conversation", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  await remember(db, "read", {
    expected: 0,
    key: "会务:旧",
    value: "签到地点改为翠竹厅，由值班员登记，时段九点。内部号码1234。",
  });
  for (const instruction of [
    "把签到地点改为翠竹厅，由值班员登记，时段九点",
    "签到地点改为翠竹厅，由值班员登记，随后通知大家",
    "签到地点改为翠竹厅，由值班员登记，时段九点，删除旧版",
    "收货地址改为松石大街29号",
    "请把签到地点改为翠竹厅",
    "取消签到地点翠竹厅的预约",
  ]) {
    const content = instruction + "……这段记录最后提到什么？";
    assert(!literalLookup(content) && !readFragment(content));
    const r = await boundedReadTurn(
      db,
      "read",
      "default",
      "read",
      [{ role: "user", id: "1", content }],
      undefined,
      new Uint8Array(32),
    );
    assert.doesNotMatch(r.reply, /内部号码|会务:/);
    assert.match(r.reply, /原文/);
    assert(!r.messageId.startsWith("mread1."));
  }
});
