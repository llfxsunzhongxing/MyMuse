import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { remember, snapshot, usable } from "../apps/server/src/personal.ts";

test("fact-only writes skip retired contact history, even on a pool shared with dependent goals", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "projection";
  let expected = 0;
  async function write(key: string, value: string, props: Record<string, unknown> = {}) {
    expected = (await remember(db, owner, { key, value, expected, ...props })).revision;
  }
  async function compare(key: string, active: boolean) {
    const {
      rows: [row],
    } = await db.query<{ usable: boolean }>(
      `SELECT usable FROM memory_projection WHERE owner=$1 AND agent_id='default' AND fact_key=$2`,
      [owner, key],
    );
    const fact = (await snapshot(db, owner)).facts.find((f) => f.key === key);
    assert(fact);
    assert.equal(usable(fact), active);
    assert.equal(row.usable, active);
  }
  await write("办公邮箱", "old@example.invalid");
  await write("开票", "抄送 old@example.invalid", { layer: "goal" });
  await write("办公邮箱", "current@example.invalid");
  await compare("开票", false);
  // Every database transaction can have its own Store object. Observe SQL
  // through the transaction wrapper rather than counting pool calls only.
  let scans = 0;
  const transaction = db.transaction.bind(db);
  db.transaction = <T>(fn: (tx: typeof db) => Promise<T>) =>
    transaction(async (tx) => {
      const original = tx.query.bind(tx);
      tx.query = <R = Record<string, unknown>>(sql: string, args?: unknown[]) => {
        if (sql.includes("SELECT DISTINCT data->>'value' AS value FROM personal_events")) scans++;
        return original<R>(sql, args);
      };
      try {
        return await fn(tx);
      } finally {
        tx.query = original;
      }
    });
  await write("报表", "第1版");
  await write("报表", "第2版");
  await write("偏好", "每周整理", { layer: "profile" });
  assert.equal(scans, 0);
  // The changed key itself has no contact name, but its text references a
  // retired mailbox. Its applicability must be checked on every visit.
  await write("回访", "核对进度", {
    layer: "conclusion",
    nextStep: "写给 old@example.invalid",
    depends: ["报表"],
  });
  assert(scans > 0);
  await compare("回访", false);
  scans = 0;
  await write("报表", "第3版");
  assert(scans > 0);
  await compare("回访", false);
  await write("办公邮箱", "old@example.invalid");
  await compare("开票", true);
  await compare("回访", false); // its pinned prerequisite changed as well
});

test("a grandchild still sees an old contact after a changed parent settles on the first pass", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "contact-depth";
  let rev = 0;
  async function add(key: string, value: string, options: Record<string, unknown> = {}) {
    rev = (await remember(db, owner, { key, value, expected: rev, ...options })).revision;
  }
  await add("工作邮箱", "first@example.invalid");
  await add("行程", "行程已预订");
  await add("付款", "酒店已付款", { depends: ["行程"] });
  await add("回执", "发送到 first@example.invalid", { depends: ["付款"], layer: "goal" });
  await add("工作邮箱", "second@example.invalid");
  async function check(expected: boolean) {
    const {
      rows: [p],
    } = await db.query<{ stale: boolean; usable: boolean; blocked_by: string[] }>(
      "SELECT stale,usable,blocked_by FROM memory_projection WHERE owner=$1 AND fact_key='回执'",
      [owner],
    );
    const fact = (await snapshot(db, owner)).facts.find((f) => f.key === "回执");
    assert(fact);
    assert.equal(p.stale, expected);
    assert.equal(p.usable, usable(fact));
    assert.deepEqual([...p.blocked_by].sort(), [...(fact.blocked ?? [])].sort());
  }
  await check(true);
  await add("行程", "重新安排");
  await check(true);
  await add("工作邮箱", "first@example.invalid");
  await check(false);
});

test("independent writes keep the outbox and future edges with five transaction statements", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "private-scope";
  const key = "出发地";
  const changes: unknown[] = [];
  const events = channel("mymuse.memory.append");
  const capture = (event: unknown) => {
    changes.push(event);
  };
  events.subscribe(capture);
  t.after(() => {
    events.unsubscribe(capture);
  });
  let calls = 0;
  const transaction = db.transaction.bind(db);
  db.transaction = <T>(fn: (tx: typeof db) => Promise<T>) =>
    transaction(async (tx) => {
      const run = tx.query.bind(tx);
      tx.query = <R = Record<string, unknown>>(sql: string, args?: unknown[]) => {
        calls++;
        return run<R>(sql, args);
      };
      try {
        return await fn(tx);
      } finally {
        tx.query = run;
      }
    });
  let expected = 0;
  async function write(value: string, extra: Record<string, unknown> = {}) {
    calls = 0;
    expected = (await remember(db, owner, { key, expected, value, ...extra })).revision;
  }
  await write("港口");
  assert.equal(calls, 5);
  await write("港口", { source: "修订来源" });
  assert.equal(calls, 5);
  const later = new Date(Date.now() + 86400000).toISOString();
  const sooner = new Date(Date.now() + 3600000).toISOString();
  await write("车站", { from: later });
  await write("码头", { until: sooner });
  const { rows } = await db.query<{ operation: string; revision: number; due: Date }>(
    "SELECT operation,revision,next_attempt_at AS due FROM memory_outbox WHERE owner=$1 ORDER BY event_id",
    [owner],
  );
  assert.deepEqual(
    rows.map((r) => [r.revision, r.operation]),
    [
      [1, "upsert"],
      [2, "metadata"],
      [3, "scheduled"],
      [3, "boundary"],
      [4, "upsert"],
      [4, "boundary"],
    ],
  );
  assert.equal(new Date(rows[2].due).toISOString(), later);
  assert.equal(new Date(rows[3].due).toISOString(), later);
  assert.equal(new Date(rows[5].due).toISOString(), sooner);
  await assert.rejects(remember(db, owner, { key, value: "旧版本", expected: 0 }), { status: 409 });
  assert.equal(changes.length, 4);
  for (const sample of changes) {
    const record = sample as Record<string, number>;
    assert.deepEqual(Object.keys(record).sort(), [
      "checkoutAndBegin",
      "commitAndNotify",
      "insert",
      "precheck",
      "projectionAndOutbox",
    ]);
    assert(Object.values(record).every((ms) => Number.isFinite(ms) && ms >= 0));
  }
});

test("suspension edges in either direction and retractions always recompute usability", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "edges";
  let expected = 0;
  async function write(key: string, extra: Record<string, unknown> = {}) {
    expected = (await remember(db, owner, { key, expected, value: "写入" + expected, ...extra }))
      .revision;
  }
  async function check(active: boolean) {
    const {
      rows: [p],
    } = await db.query<{ usable: boolean; revision: number }>(
      "SELECT usable,revision FROM memory_projection WHERE owner=$1 AND fact_key='通勤'",
      [owner],
    );
    const truth = (await snapshot(db, owner)).facts.find((f) => f.key === "通勤");
    assert(truth);
    assert.equal(p.revision, truth.revision);
    assert.equal(p.usable, usable(truth));
    assert.equal(p.usable, active);
  }
  await write("通勤");
  await write("脚伤", { suspends: ["通勤"] });
  await check(false);
  await write("通勤");
  await check(false);
  await write("脚伤");
  await check(true);
  await write("通勤", { status: "retracted" });
  await check(false);
  await write("通勤");
  await check(true);
});
