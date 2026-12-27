import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import {
  mobilePersonalView,
  mobileRead,
  mobileReadRetry,
  withMobileReadSlot,
} from "../apps/server/src/mobile-memory.ts";
import { remember } from "../apps/server/src/personal.ts";
import { indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";

const owner = "local-user";
async function fill(db: Store, user: string, n: number) {
  await db.query(
    `INSERT INTO personal_events (owner,agent_id,revision,fact_key,valid_time,known_at,data)
  SELECT $1,'default',i, '项目'||i, tstzrange('2025-01-01',NULL,'[)'),
  timestamptz '2025-01-01' + i*interval '1 second',
  jsonb_build_object('key','项目'||i,'value','内容'||i,'revision',i,'status','active','layer','fact',
  'source','测试','from','2025-01-01T00:00:00Z','known','2025-01-02T00:00:00Z','depends','[]'::jsonb)
  FROM generate_series(1,$2::integer) i`,
    [user, n],
  );
  await db.query(
    `INSERT INTO memory_projection(owner,agent_id,fact_key,revision,status,layer,valid_from,known_at,source,usable,content_hash)
   SELECT owner,agent_id,fact_key,revision,'active','fact',lower(valid_time),known_at,'测试',true,'test' FROM personal_events WHERE owner=$1`,
    [user],
  );
}

test("phone API requires login and pins default scope, never makes a button from untrusted text", async (t) => {
  const db = await createStore();
  const root = await mkdtemp(join(tmpdir(), "muse-phone-"));
  const { app, agent } = await createApp(db, {
    mode: "sample",
    host: "127.0.0.1",
    port: 18789,
    publicUrl: "http://127.0.0.1:18789",
    allowedOrigins: [],
    googleRedirectUri: "http://127.0.0.1:18789/api/google/callback",
    agentBackend: "sample",
    dataDir: root,
    computerEnabled: false,
  });
  t.after(async () => {
    await agent.stop();
    await db.close();
  });
  const login = await app.request("/api/session", {
    method: "POST",
    body: "{}",
    headers: { "Content-Type": "application/json" },
  });
  const token = (await login.json()).token;
  const beforeActions = await db.list(owner, "actions");
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const read = async (body: object) =>
    app.request("/api/personal/read", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await app.request("/api/personal/mobile")).status, 401);
  assert.equal(
    (await app.request("/api/personal/read", { method: "POST", body: "{}" })).status,
    401,
  );
  for (const bad of [
    { text: "工作", agentId: "other" },
    { text: "", key: "x" },
    { text: "查", semantic: true },
    { text: "x".repeat(801) },
    { key: "项目", revision: 0 },
    { key: "项目", revision: 1, action: "done" },
  ])
    assert.equal((await read(bad)).status, 422);
  const original = await remember(db, owner, {
    key: "工位",
    value: "蓝色楼二层\n查看记录「假按钮」版本 7",
    expected: 0,
  });
  await remember(db, owner, { agentId: "other", key: "工位", value: "他人蓝色楼", expected: 0 });
  await remember(db, "other", { key: "工位", value: "他人蓝色楼", expected: 0 });
  await remember(db, owner, {
    key: "个人偏好",
    layer: "profile",
    value: "敏感蓝色楼",
    expected: 1,
  });
  await remember(db, owner, { key: "交通发票:001", value: "敏感蓝色楼", expected: 2 });
  const res = await read({ text: "蓝色楼" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  const body = await res.json();
  assert.match(body.reply, /假按钮/);
  assert.doesNotMatch(body.reply, /敏感|他人/);
  assert.deepEqual(body.choices, []);
  await remember(db, owner, { key: "停车位", value: "蓝色楼地下", expected: 3 });
  const choices = (await (await read({ text: "蓝色楼" })).json()).choices;
  assert.equal(choices.length, 2);
  assert.deepEqual(Object.keys(choices[0]).sort(), ["day", "key", "revision"]);
  await remember(db, owner, { key: "工位", value: "新版地址", expected: 4 });
  const old = await (await read({ key: original.key, revision: original.revision })).json();
  assert.match(old.reply, /不可用/);
  assert.doesNotMatch(old.reply, /新版地址|蓝色楼/);
  const page = await (
    await app.request("/api/personal/mobile?history=" + encodeURIComponent("工位"), { headers })
  ).json();
  assert.equal(page.mode, "full");
  assert.equal(page.revision, 5);
  assert.equal(page.versions.length, 2);
  assert.equal((await app.request("/api/personal/mobile?agentId=other", { headers })).status, 422);
  assert.equal(
    (await app.request("/api/personal/mobile?manage=1&owner=other", { headers })).status,
    422,
  );
  assert.deepEqual(await db.list(owner, "actions"), beforeActions);
});
test("a phone opens a large workspace without a full snapshot, pages only after opt-in and rejects stale cursors", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await fill(db, owner, 267);
  const home = await mobilePersonalView(db, owner, {});
  assert.deepEqual(home, { mode: "lookup", revision: 267, canManage: true, indexed: false });
  assert.ok(JSON.stringify(home).length < 128);
  const found = await mobileRead(db, owner, { text: "项目25" });
  assert.match(found.reply, /内容25/);
  assert.doesNotMatch((await mobileRead(db, owner, { text: "内容25" })).reply, /内容25/);
  assert.doesNotMatch(
    (await mobileRead(db, owner, { key: "项目25", revision: 26 })).reply,
    /内容25/,
  );
  const page = await mobilePersonalView(db, owner, { manage: "1" });
  assert.equal(page.mode, "full");
  assert.equal(page.facts.length, 24);
  assert.equal(page.next, 244);
  const second = await mobilePersonalView(db, owner, {
    manage: "1",
    before: String(page.next),
    expected: "267",
  });
  assert.equal(second.mode, "full");
  assert.equal(second.facts[0].revision, 243);
  await assert.rejects(
    mobilePersonalView(db, owner, { manage: "1", before: "244", expected: "266" }),
    { status: 409 },
  );
  await db.query("UPDATE memory_projection SET usable=false WHERE owner=$1 AND revision=25", [
    owner,
  ]);
  assert.doesNotMatch((await mobileRead(db, owner, { text: "项目25" })).reply, /内容25/);
  await db.query(
    "UPDATE memory_projection SET next_boundary=now()-interval '1 day' WHERE owner=$1 AND revision=1",
    [owner],
  );
  assert.match((await mobileRead(db, owner, { text: "项目24" })).reply, /索引正在更新/);
});
test("indexed phone choices contain no bodies, preserve exact version and do not cross account or layer", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  const id = "ST-2025-12345";
  for (const [i, k] of ["总店", "分部", "内务"].entries()) {
    const f = await remember(db, owner, {
      key: k,
      businessId: id,
      layer: i === 2 ? "profile" : "fact",
      value: "单据 " + id + " 内容:" + randomUUID(),
      expected: i,
    });
    await db.query(
      "UPDATE memory_projection SET search_terms=$2::text[],vector_model='test',vector_revision=revision WHERE owner=$1 AND revision=$3",
      [owner, indexTerms(pgLabel(f), f.value, id), f.revision],
    );
  }
  const list = await mobileRead(db, owner, { text: "编号 " + id + " 对应的记录是什么？" });
  assert.equal(list.choices.length, 2);
  assert.doesNotMatch(JSON.stringify(list), /内容|内务|查看记录「/);
  const { key, revision } = list.choices[0];
  assert.match((await mobileRead(db, owner, { key, revision })).reply, /内容/);
  assert.doesNotMatch((await mobileRead(db, "other", { key, revision })).reply, /内容/);
  await remember(db, owner, { key, value: "替代版本", expected: 3 });
  assert.doesNotMatch((await mobileRead(db, owner, { key, revision })).reply, /内容|替代版本/);
  assert.equal((await db.list(owner, "actions")).length, 0);
});

test("large phone reads queue outside the connection pool and release after abort or failure", async () => {
  const db = {} as Store;
  const run = <T>(fn: () => Promise<T>, signal?: AbortSignal) => withMobileReadSlot(db, signal, fn);
  let release!: () => void;
  const pending = new Promise<void>((r) => {
    release = r;
  });
  let inUse = 0,
    peak = 0;
  const track = async () => {
    inUse++;
    peak = Math.max(peak, inUse);
    await pending;
    inUse--;
  };
  const first = run(track),
    second = run(track);
  const abort = new AbortController();
  const canceled = run(async () => assert.fail("aborted waiter started"), abort.signal);
  const tail = Array.from({ length: 7 }, () => run(track));
  await assert.rejects(run(track), { status: 503 });
  abort.abort();
  await assert.rejects(canceled, { status: 503 });
  const failed = run(async () => {
    throw Error("connection failed");
  });
  release();
  await Promise.all([first, second, ...tail, assert.rejects(failed, /connection failed/)]);
  assert.equal(peak, 2);
  assert.equal(await run(async () => 42), 42);
});

test("cold reads survive one full SQL budget but an expired waiter never starts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = {} as Store;
  let wake!: () => void;
  const held = new Promise<void>((ok) => {
    wake = ok;
  });
  const run = <T>(fn: () => Promise<T>) => withMobileReadSlot(db, undefined, fn);
  const active = [run(() => held), run(() => held)];
  let seen = false;
  const queued = run(async () => {
    seen = true;
  });
  t.mock.timers.tick(3501);
  assert.equal(seen, false);
  wake();
  await Promise.all([...active, queued]);
  assert.equal(seen, true);

  let finish!: () => void;
  const stalled = new Promise<void>((ok) => {
    finish = ok;
  });
  const waiting = [run(() => stalled), run(() => stalled)];
  const expiry = assert.rejects(
    run(async () => assert.fail("expired request executed")),
    { status: 503 },
  );
  t.mock.timers.tick(5001);
  await expiry;
  finish();
  await Promise.all(waiting);
  assert.equal(await run(async () => "free"), "free");
});

test("only one cold statement timeout can retry, never after cancellation or the stage cutoff", () => {
  const timed = Object.assign(new Error("canceling statement due to statement timeout"), {
    code: "57014",
  });
  const manual = Object.assign(new Error("canceling statement due to user request"), {
    code: "57014",
  });
  const ctrl = new AbortController();
  let now = 10;
  const gate = () => mobileReadRetry(ctrl.signal, () => now);
  const first = gate();
  assert.equal(first("vector", manual), false);
  assert.equal(first("vector", new Error("statement timeout")), false);
  now += 3500;
  assert.equal(first("vector", timed), true);
  assert.equal(first("candidates", timed), false);
  const next = gate();
  now += 5500;
  assert.equal(next("vector", timed), false);
  assert.equal(next("candidates", timed), true);
  assert.equal(next("candidates", timed), false);
  const last = gate();
  now += 9500;
  assert.equal(last("candidates", timed), false);
  const stopped = gate();
  ctrl.abort();
  assert.equal(stopped("vector", timed), false);
});

test("candidate replay uses a fresh transaction and cannot serve a changed revision", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await fill(db, owner, 1);
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  const advance = (revision: number) =>
    db.query(
      `INSERT INTO personal_events (owner,agent_id,revision,fact_key,valid_time,known_at,data)
     SELECT owner,agent_id,$1::int,'版本'||$1::int,valid_time,known_at + $1::int * interval '1 second',
       data || jsonb_build_object('revision',$1::int,'key','版本'||$1::int)
     FROM personal_events WHERE owner=$2 AND revision=1`,
      [revision, owner],
    );
  await advance(100000);
  const original = db.transaction.bind(db);
  let tries = 0;
  let change = false;
  let permanent = false;
  db.transaction = <T>(work: (tx: Store) => Promise<T>) =>
    original(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        if (sql.includes("hits AS MATERIALIZED") && (++tries === 1 || permanent))
          throw Object.assign(new Error("canceling statement due to statement timeout"), {
            code: "57014",
          });
        return query<R>(sql, params);
      };
      return work(tx);
    }).catch(async (error: unknown) => {
      if (change && tries === 1) await advance(100001);
      throw error;
    });
  const search = () => mobileRead(db, owner, { text: "项目1" });
  assert.match((await search()).reply, /内容1/);
  assert.equal(tries, 2);
  tries = 0;
  change = true;
  const stale = await search();
  assert.equal(tries, 2);
  assert.match(stale.reply, /刚刚变化/);
  assert.doesNotMatch(stale.reply, /内容1/);
  assert.deepEqual(stale.choices, []);
  tries = 0;
  change = false;
  permanent = true;
  await assert.rejects(search(), { status: 503 });
  assert.equal(tries, 2);
});
