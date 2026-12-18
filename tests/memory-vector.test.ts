import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { personalProjection, personalView, remember } from "../apps/server/src/personal.ts";
import { recallVectors, suggest } from "../apps/server/src/suggest.ts";

test("dense search scores the authorized universe before lexical cutoffs, invalidates old content and fails closed on invalid scores", async (t) => {
  const db = await createStore();
  const previous = process.env.MYMUSE_VECTOR_RECALL;
  const seen: string[][] = [];
  let broken = false;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { candidates } = JSON.parse(text) as { candidates: string[] };
    seen.push(candidates);
    res.end(
      JSON.stringify({
        scores: broken ? [1] : candidates.map((s) => (s.includes("去兽医站") ? 0.92 : 0.2)),
      }),
    );
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.MYMUSE_VECTOR_RECALL;
    else process.env.MYMUSE_VECTOR_RECALL = previous;
    server.closeAllConnections();
    server.close();
    await db.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port;
  process.env.MYMUSE_VECTOR_RECALL = "true";
  const owner = "fixture";
  await remember(db, owner, { key: "照护", value: "去兽医站", expected: 0 });
  await remember(db, owner, { key: "隐私", value: "private-agent", agentId: "other", expected: 0 });
  await remember(db, "other", { key: "隐私", value: "private-owner", expected: 0 });
  await remember(db, owner, {
    key: "无效",
    value: "private-disputed",
    status: "disputed",
    expected: 1,
  });
  const query = "宠物生病怎么办";
  for (let n = 0; n < 70; n++)
    await remember(db, owner, { key: "记录" + n, value: "其他" + n, expected: 2 + n });
  const hint = await suggest(db, owner, { text: query }, url);
  assert.equal(hint.related[0], "照护");
  assert.equal(seen[0].length, 71);
  assert.doesNotMatch(JSON.stringify(seen), /private-/);
  await remember(db, owner, { key: "照护", value: "已解决", status: "retracted", expected: 72 });
  await suggest(db, owner, { text: query }, url);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /兽医站/);
  const rows = [
    { score: 1, label: "a" },
    { score: 2, label: "b" },
  ];
  const bulk = Array.from({ length: 100000 }, (_, i) => ({
    score: 0,
    label: i === 99999 ? "去兽医站" : "杂项" + i,
  }));
  assert.equal(await recallVectors(url, query, bulk), true);
  assert.ok(bulk[99999].score > 1);
  const calls = seen.length;
  assert.equal(await recallVectors(url, query, [...bulk, bulk[0]]), false);
  assert.equal(seen.length, calls);
  broken = true;
  assert.equal(await recallVectors(url, query, rows), false);
  assert.deepEqual(
    rows.map((r) => r.score),
    [1, 2],
  );
  process.env.MYMUSE_VECTOR_RECALL = "false";
  assert.equal(await recallVectors(url, query, rows), false);
  assert.equal(seen.length, calls + 1);
});
test("monthly projection is derived, scoped, and correctable without promoting stale dependencies", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "month";
  const from = "2022-12-12T00:00:00+08:00";
  await remember(db, owner, { key: "资格", value: "有效", from, expected: 0 });
  const original = await remember(db, owner, {
    key: "申请",
    value: "递交材料",
    from,
    layer: "goal",
    depends: ["资格"],
    expected: 1,
  });
  await remember(db, owner, {
    key: "资格",
    value: "取消",
    status: "retracted",
    from: "2022-12-25T00:00:00+08:00",
    expected: 2,
  });
  const valid = "2022-12-31T16:00:00Z";
  const old = await personalView(db, owner, { valid, known: original.known });
  const now = await personalView(db, owner, { valid });
  assert.equal(old.monthly.carry[0].open[0].revision, 2);
  assert.equal(now.monthly.month, "2023-01");
  assert.equal(now.monthly.carry[0].review[0].key, "申请");
  assert.deepEqual(now.monthly.carry[0].open, []);
  assert.deepEqual((await personalView(db, owner, { valid, agentId: "other" })).monthly.carry, []);
  const { entries } = await personalProjection(db, owner, "default");
  assert.ok(entries.some((m) => m.id === "personal:carry"));
  assert.doesNotMatch(JSON.stringify(entries), /递交材料/);
  assert.equal((await personalView(db, owner, {})).revision, 3);
});

test("the same policy revision invalidates an approval at a Beijing month boundary", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "approval";
  await remember(db, owner, {
    expected: 0,
    key: "交通报销额度",
    value: "900",
    from: "2025-12-01T00:00:00+08:00",
  });
  const before = await personalView(db, owner, { valid: "2025-12-31T15:59:59Z" });
  const after = await personalView(db, owner, { valid: "2025-12-31T16:00:00Z" });
  assert.equal(before.revision, after.revision);
  assert.notEqual(before.stamp, after.stamp);
  assert.equal(
    after.stamp,
    (await personalView(db, owner, { valid: "2026-01-02T03:00:00Z" })).stamp,
  );
});
