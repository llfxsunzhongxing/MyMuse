import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { remember, snapshot, usable } from "../apps/server/src/personal.ts";

test("hot-scope snapshot seeks distinct keys but derives every state from the database", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "scope-a";
  const query = t.mock.method(db, "query");
  function plans() {
    return query.mock.calls.filter((c) => String(c.arguments[0]).includes("history_keys(")).length;
  }
  // A deliberately incomplete projection must not hide history.
  await db.query(
    `
    INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
    SELECT $1,'default',n,'进度',tstzrange('2000-01-01',null,'[)'),
      '2000-01-01'::timestamptz+n*interval '1 second',
      jsonb_build_object('key','进度','value',n::text,'revision',n,'status','active','layer','fact','depends','[]'::jsonb)
    FROM generate_series(1,1024) AS n`,
    [owner],
  );
  const full = await snapshot(db, owner);
  assert.equal(plans(), 0);
  const quick = await snapshot(db, owner);
  assert.equal(plans(), 1);
  assert.equal(quick.stamp, full.stamp);
  assert.deepEqual(quick.facts, full.facts);
  let revision = full.revision;
  async function add(key: string, value: string, extra: Record<string, unknown> = {}) {
    const row = await remember(db, owner, { expected: revision, key, value, ...extra });
    revision = row.revision;
    return row;
  }
  await add("送件邮箱", "past@example.invalid");
  await add("住址", "旧居路十三号");
  await add("寄件", "寄往旧居路十三号", { layer: "goal" });
  await add("抄送", "past@example.invalid", { layer: "conclusion" });
  await add("送件邮箱", "now@example.invalid");
  await add("住址", "新家路一号");
  await add("进度", "以后生效", { from: "2099-01-01T00:00:00Z" });
  await add("进度", "已经失效", { from: "2001-01-01T00:00:00Z", until: "2002-01-01T00:00:00Z" });
  await add("过期", "没有有效版本", {
    from: "2001-01-01T00:00:00Z",
    until: "2002-01-01T00:00:00Z",
  });
  await add("工作", "停用", { status: "retracted" });
  const updated = await snapshot(db, owner);
  assert.equal(plans(), 2);
  assert.equal(updated.revision, revision);
  assert.notEqual(updated.stamp, full.stamp);
  assert.equal(updated.facts.find((f) => f.key === "进度")?.revision, 1024);
  assert(!updated.facts.some((f) => f.key === "过期"));
  assert(updated.isRetired("旧居路十三号"));
  assert(updated.isRetired("past@example.invalid"));
  assert(!updated.isRetired("now@example.invalid"));
  for (const k of ["抄送", "寄件", "工作"])
    assert(!usable(updated.facts.find((f) => f.key === k)!));
  const exact = await snapshot(db, owner, "default", updated.at);
  assert.deepEqual(updated.facts, exact.facts);
  assert.equal(updated.stamp, exact.stamp);
  const past = await snapshot(db, owner, "default", updated.at, "2000-01-01T00:00:20Z");
  assert.equal(past.revision, 20);
  const tracked = await snapshot(db, owner, "default", undefined, undefined, true);
  assert.equal(tracked.stamp, updated.stamp);
  assert(tracked.boundary);
  assert.equal((await snapshot(db, owner, "other")).revision, 0);
  assert.equal((await snapshot(db, "scope-b")).revision, 0);
  assert.equal(plans(), 2);
  await assert.rejects(
    remember(db, owner, { expected: quick.revision, key: "进度", value: "过时" }),
    (e: unknown) => e instanceof AppError && e.status === 409,
  );
  // Insert many new keys in one transaction. A stale plan cannot truncate
  // the read even when an outside writer bypassed the projection entirely.
  await db.query(
    `
    INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
    SELECT owner,agent_id,revision+n,'新增'||n,valid_time,known_at+interval '1 year'+n*interval '1 millisecond',
      data||jsonb_build_object('key','新增'||n,'revision',revision+n,'status','active')
    FROM personal_events,generate_series(1,130) AS n
    WHERE owner=$1 AND agent_id='default' AND revision=$2`,
    [owner, revision],
  );
  const expanded = await snapshot(db, owner);
  assert.equal(plans(), 3);
  assert.equal(expanded.facts.length, updated.facts.length + 130);
  assert.equal(expanded.revision, revision + 130);
  assert.deepEqual((await snapshot(db, owner)).facts, expanded.facts);
  assert.equal(plans(), 3);
});
