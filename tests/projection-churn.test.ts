import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import {
  advanceWatermark,
  chunkText,
  claimOutbox,
  completeOutbox,
  contentHash,
  processOutbox,
  projectionChunks,
  retrievalText,
} from "../apps/server/src/memory-projection.ts";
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

test("watermarks stop at the oldest unfinished event and never regress across models or agents", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "watermark";
  const mark = (agent = "default", generation = 1) =>
    advanceWatermark(db, owner, agent, { generation });
  assert.equal(await mark(), 0);
  for (let i = 0; i < 4; i++)
    await remember(db, owner, { key: "项目", value: "第" + i + "版", expected: i });
  const first = await claimOutbox(db, owner, "default");
  assert(first);
  assert.equal(first.revision, 1);
  // Completing a shared prefix must never jump over an unacknowledged head.
  assert.equal(await mark(), 0);
  assert.equal(await claimOutbox(db, owner, "default"), null);
  const bogus = { ...first, lease_token: "wrong" };
  assert.equal((await completeOutbox(db, bogus)).completed, false);
  assert.equal((await completeOutbox(db, first)).watermark, 1);
  assert.equal(await mark("other"), 0);
  assert.equal((await processOutbox(db, owner, "default", { maxEvents: 1 })).watermark, 2);
  assert.equal(await mark("default", 2), 2);
  assert.equal((await processOutbox(db, owner, "default")).watermark, 4);
  assert.equal((await completeOutbox(db, first)).completed, false);
  await remember(db, owner, {
    key: "通知",
    value: "明天",
    expected: 4,
    from: new Date(Date.now() + 86400000).toISOString(),
  });
  assert.equal(await mark(), 4);
  assert.equal(await mark("default", 2), 4);
  const { rows } = await db.query(
    "SELECT consumed_through_revision FROM memory_index_state WHERE owner=$1 AND agent_id='other'",
    [owner],
  );
  assert.deepEqual(rows, [{ consumed_through_revision: 0 }]);
});

test("chunk batching preserves repeated ordinals and reuses IDs only for the same scope and generation", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "chunking";
  const value = "林".repeat(580);
  const write = async (expected: number, agentId = "default") => {
    const fact = await remember(db, owner, {
      key: "文字",
      value,
      expected,
      source: "笔记" + expected,
      agentId,
    });
    const run = await processOutbox(db, owner, agentId);
    assert.equal(run.failed, 0);
    const rows = await projectionChunks(db, owner, agentId);
    assert.deepEqual(
      rows.map((r) => r.chunk_no),
      [0, 1, 2, 3],
    );
    assert.deepEqual(
      rows.map((r) => r.content_hash),
      chunkText(retrievalText(fact)).map(contentHash),
    );
    return rows;
  };
  const base = await write(0);
  assert.equal(base[1].content_hash, base[2].content_hash);
  await db.query("UPDATE memory_chunks SET index_id='saved' WHERE owner=$1 AND chunk_no=1", [
    owner,
  ]);
  const work = await write(0, "work");
  assert(work.every((r) => r.index_id !== "saved"));
  await db.query(
    "INSERT INTO memory_chunks(owner,agent_id,fact_key,revision,chunk_no,content_hash,index_id,generation) VALUES ($1,'default','文字',1,1,$2,'zz-other',2)",
    [owner, base[1].content_hash],
  );
  const next = await write(1);
  assert(next.every((r) => r.revision === 2));
  assert.deepEqual(
    next.slice(1, 3).map((r) => r.index_id),
    ["saved", "saved"],
  );
});

test("a local chunk failure keeps earlier acknowledgements and blocks later revisions until retry", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "chunk-rollback";
  const agent = "default";
  for (let i = 0; i < 4; i++)
    await remember(db, owner, { key: "数据" + i, value: "正文" + i, expected: i });
  // Inject an actual SQL failure after the second insert, not a JS exception
  // before any changes, to exercise recovery from a failed PG transaction.
  await db.query(`CREATE FUNCTION reject_chunk() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN IF NEW.fact_key='数据1' THEN RAISE EXCEPTION 'synthetic insert rejection'; END IF; RETURN NEW; END $$`);
  await db.query(
    "CREATE TRIGGER reject_after_insert AFTER INSERT ON memory_chunks FOR EACH ROW EXECUTE FUNCTION reject_chunk()",
  );
  const run = await processOutbox(db, owner, agent);
  assert.equal(run.processed, 1);
  assert.equal(run.failed, 1);
  assert.equal(run.watermark, 1);
  assert.match(run.lastError ?? "", /synthetic insert rejection/);
  const state = async () =>
    (
      await db.query<{
        revision: number;
        attempts: number;
        ok: boolean;
        retry: boolean;
        leased: boolean;
      }>(
        "SELECT revision,attempts,processed_at IS NOT NULL ok,last_error IS NOT NULL retry,lease_token IS NOT NULL leased FROM memory_outbox WHERE owner=$1 ORDER BY revision",
        [owner],
      )
    ).rows;
  const rows = await state();
  assert.deepEqual(
    rows.map((v) => v.attempts),
    [1, 1, 0, 0],
  );
  assert.deepEqual(
    rows.map((v) => v.retry),
    [false, true, false, false],
  );
  assert(rows.every((v) => !v.leased));
  assert.deepEqual(
    (await projectionChunks(db, owner, agent)).map((v) => v.revision),
    [1],
  );
  await db.query("DROP TRIGGER reject_after_insert ON memory_chunks");
  await db.query("UPDATE memory_outbox SET next_attempt_at=now() WHERE owner=$1 AND revision=2", [
    owner,
  ]);
  const limited = await processOutbox(db, owner, agent, { maxEvents: 2 });
  assert.equal(limited.processed, 2);
  assert.equal(limited.watermark, 3);
  assert.equal((await processOutbox(db, owner, agent)).watermark, 4);
  const final = await state();
  assert(final.every((v) => v.ok && !v.leased && !v.retry));
  assert.deepEqual(
    final.map((v) => v.attempts),
    [1, 2, 1, 1],
  );
  assert.equal((await projectionChunks(db, owner, agent)).length, 4);
});

test("a rolled-back local transaction publishes neither a claim nor a chunk", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "chunk-crash";
  await remember(db, owner, { key: "样本", value: "A", expected: 0 });
  await remember(db, owner, { key: "后续", value: "B", expected: 1 });
  const transact = db.transaction.bind(db);
  db.transaction = async (work) =>
    transact(async (tx) => {
      await work(tx);
      throw Error("abort before commit");
    });
  await assert.rejects(processOutbox(db, owner, "default"), /abort before commit/);
  db.transaction = transact;
  assert.equal((await projectionChunks(db, owner, "default")).length, 0);
  const rows = await db.query(
    "SELECT attempts FROM memory_outbox WHERE owner=$1 AND lease_token IS NULL AND processed_at IS NULL",
    [owner],
  );
  assert.deepEqual(rows.rows, [{ attempts: 0 }, { attempts: 0 }]);
  const drain = await processOutbox(db, owner, "default");
  assert.equal(drain.processed, 2);
  assert.equal(drain.failed, 0);
  assert.equal(drain.watermark, 2);
  assert.equal((await processOutbox(db, owner, "default")).processed, 0);
});
