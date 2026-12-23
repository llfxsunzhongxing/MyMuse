import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStore } from "../apps/server/src/db.ts";
import { remember } from "../apps/server/src/personal.ts";
import { recallVectors, suggest } from "../apps/server/src/suggest.ts";
import { pageScores } from "../apps/server/src/vector-pages.ts";

test("incremental snapshots respect scope, writes and expiry even when the revision stays fixed", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
  process.env.MYMUSE_VECTOR_RECALL = "true";
  const query = { text: "例会" };
  const keys = async (owner = "a") => (await suggest(db, owner, query)).related;
  await remember(db, "a", { key: "旧", value: "例会", expected: 0 });
  assert.deepEqual(await keys(), ["旧"]);
  assert.deepEqual(await keys("b"), []);
  await remember(db, "a", {
    key: "新",
    value: "例会",
    expected: 1,
    until: new Date(Date.now() + 900).toISOString(),
  });
  assert.deepEqual(await keys(), ["新", "旧"]);
  await delay(950);
  assert.deepEqual(await keys(), ["旧"]);
  await remember(db, "a", { key: "旧", value: "删除", expected: 2, status: "retracted" });
  assert.deepEqual(await keys(), []);
});

test("coalesced page uploads, caller deadlines, score ordering and invalid responses", async (t) => {
  let uploads = 0,
    broken = false;
  const stored = new Map<string, string[]>();
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { pages } = JSON.parse(data);
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/pages")) {
      uploads++;
      await delay(150);
      for (const page of pages) stored.set(page.digest, JSON.parse(page.payload.slice(32)));
      res.end("{}");
      return;
    }
    if (broken) {
      res.end(JSON.stringify({ scores: "AAAA" }));
      return;
    }
    const missing = pages.filter((p: string) => !stored.has(p));
    const scores = Buffer.from(
      new Float32Array(pages.flatMap((p: string) => stored.get(p) ?? []).map(Number)).buffer,
    ).toString("base64");
    res.end(JSON.stringify(missing.length ? { missing } : { scores }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const url = "http://127.0.0.1:" + a.port;
  const rows = [0.5, 1, 0.25, 0].map((n) => ({ label: String(n), score: 0 }));
  const get = (ms = 3000) => pageScores(url, "测试", rows, ms);
  const tasks = Promise.all([get(), get()]);
  await delay(20);
  await assert.rejects(get(60));
  for (const result of await tasks) assert.deepEqual(result, [0.5, 1, 0.25, 0]);
  assert.equal(uploads, 1);
  broken = true;
  process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
  process.env.MYMUSE_VECTOR_RECALL = "true";
  assert.equal(await recallVectors(url, "测试", rows), false);
  assert(rows.every((r) => r.score === 0));
});

test("a withdrawal during in-flight search forces a fresh view before returning", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
  process.env.MYMUSE_VECTOR_RECALL = "true";
  await remember(db, "a", { key: "旧结论", value: "本周骑行", expected: 0 });
  let requests = 0;
  const server = createServer(async (req, res) => {
    req.resume();
    requests++;
    if (requests === 1)
      await remember(db, "a", { key: "旧结论", value: "取消", status: "retracted", expected: 1 });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ scores: Buffer.from(new Float32Array([1]).buffer).toString("base64") }),
    );
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const result = await suggest(db, "a", { text: "本周安排" }, "http://127.0.0.1:" + a.port);
  assert.equal(requests, 1);
  assert.equal(result.revision, 2);
  assert.deepEqual(result.related, []);
});

test("weak matches only break ties for suggestions; keep lexical and execution priorities", async (t) => {
  process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
  process.env.MYMUSE_VECTOR_RECALL = "true";
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ scores: Buffer.from(new Float32Array([0.35]).buffer).toString("base64") }),
    );
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const url = "http://127.0.0.1:" + a.port;
  const rows = [{ label: "例会", score: 0 }];
  assert(await recallVectors(url, "事项", rows));
  assert.equal(rows[0].score, 0);
  assert(await recallVectors(url, "事项", rows, {}));
  assert(rows[0].score > 0 && rows[0].score < 0.001);
  rows[0].score = 1;
  assert(await recallVectors(url, "事项", rows, {}));
  assert.equal(rows[0].score, 1);
});

test("immutable lookup recovers once on a truncated connection but never loops on resets or HTTP errors", async (t) => {
  let attempts = 0;
  let mode = "truncated";
  const server = createServer((req, res) => {
    attempts++;
    req.resume();
    if (mode === "busy") {
      res.writeHead(503);
      res.end("{}");
      return;
    }
    if (mode === "reset") {
      req.socket.destroy();
      return;
    }
    if (attempts === 1) {
      res.writeHead(200, { "Content-Length": "120" });
      res.write("{", () => res.destroy());
      return;
    }
    assert.equal(req.headers.connection, "close");
    res.end(JSON.stringify({ scores: Buffer.alloc(4).toString("base64") }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const read = () => pageScores(`http://127.0.0.1:${a.port}`, "例会", [{ label: "一次" }], 2000);
  assert.deepEqual(await read(), [0]);
  assert.equal(attempts, 2);
  mode = "reset";
  await assert.rejects(read(), { code: "ECONNRESET" });
  assert.equal(attempts, 4);
  mode = "busy";
  await assert.rejects(read(), /unavailable/);
  assert.equal(attempts, 5);
});
test("verbatim evidence stays visible among many activity conflicts", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const text = "医嘱要求腿受伤期间继续休息";
  await remember(db, "match", { expected: 0, key: "病历", value: text });
  for (let i = 1; i <= 12; i++)
    await remember(db, "match", { expected: i, key: `计划${i}`, value: "骑行去公园" });
  const result = await suggest(db, "match", { text });
  assert.equal(result.related[0], "病历");
  assert.equal(result.conflicts.length, 12);
});

test("large cold publications use at most two concurrent batches and retain explicit budgets", async (t) => {
  const rows = Array.from({ length: 2400 }, (_, i) => ({ label: "row-" + i }));
  let active = 0,
    peak = 0,
    uploads = 0;
  const stored = new Set<string>();
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { pages } = JSON.parse(data);
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/pages")) {
      uploads++;
      peak = Math.max(peak, ++active);
      await delay(15);
      for (const p of pages) stored.add(p.digest);
      active--;
      res.end("{}");
    } else {
      const missing = pages.filter((p: string) => !stored.has(p));
      res.end(
        JSON.stringify(
          missing.length
            ? { missing }
            : { scores: Buffer.alloc(rows.length * 4).toString("base64") },
        ),
      );
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const url = "http://127.0.0.1:" + a.port;
  await assert.rejects(pageScores(url, "probe", rows, 150));
  await delay(60);
  const count = uploads;
  await delay(60);
  assert.equal(uploads, count);
  stored.clear();
  const scores = await pageScores(url, "probe", rows, 200, undefined, 5000);
  assert.equal(scores.length, rows.length);
  assert.equal(peak, 2);
  assert(stored.size >= 128);
  const before = uploads;
  assert.deepEqual(await pageScores(url, "probe", rows, 1000), scores);
  assert.equal(uploads, before);

  // The first reader gives up, a second one observes the same publication.
  const token = {};
  const total = stored.size;
  const expected = Math.ceil(total / 8);
  stored.clear();
  const read = (ms: number, valid = async () => true) =>
    pageScores(url, "independent query", rows, ms, token, ms, valid);
  const foreground = rows.slice();
  await assert.rejects(
    pageScores(url, "probe", foreground, 120, token, 120, async () => true),
    /budget/,
  );
  foreground.splice(64);
  const progress = stored.size;
  assert(progress > 0 && progress < total);
  await delay(70);
  assert(stored.size > progress);
  await assert.rejects(read(40), /budget/);
  assert.deepEqual(await read(4000), scores);
  assert.equal(uploads - before, expected);
  assert.equal(peak, 2);

  // A revision or validity edge during recovery stops further batches.
  stored.clear();
  let checks = 0;
  await assert.rejects(
    read(3000, async () => ++checks <= 4),
    /Stale/,
  );
  const stopped = uploads;
  await delay(80);
  assert.equal(uploads, stopped);
  assert.equal(stored.size, 32);
  assert.deepEqual(await read(4000), scores);
  assert.equal(uploads - stopped, Math.ceil((total - 32) / 8));
});

test("restart manifests are scoped by owner, agent, key and exact content", async (t) => {
  const prev = process.env.MYMUSE_VECTOR_PAGE_KEY;
  t.after(() => {
    if (prev === undefined) delete process.env.MYMUSE_VECTOR_PAGE_KEY;
    else process.env.MYMUSE_VECTOR_PAGE_KEY = prev;
  });
  const refs: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    refs.push(JSON.parse(body).pages[0]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ scores: Buffer.alloc(4).toString("base64") }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const a = server.address();
  assert(a && typeof a !== "string");
  const token = {};
  const read = (scope: string, label = "fact") =>
    pageScores(
      "http://127.0.0.1:" + a.port,
      "req",
      [{ label }],
      1000,
      label === "fact" ? token : {},
      1000,
      undefined,
      scope,
    );
  process.env.MYMUSE_VECTOR_PAGE_KEY = "12".repeat(32);
  await read("u1:a");
  await read("u1:a");
  await read("u2:a");
  await read("u1:b");
  await read("u1:a", "change");
  process.env.MYMUSE_VECTOR_PAGE_KEY = "32".repeat(32);
  await read("u1:a");
  assert.equal(refs[0], refs[1]);
  assert.equal(new Set(refs).size, 5);
});
