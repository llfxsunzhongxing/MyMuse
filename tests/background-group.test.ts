import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, Store } from "../apps/server/src/db.ts";
import { snapshot, coordinateBackgroundMemory as submit } from "../apps/server/src/personal.ts";

test("queued jobs share durable commits, roll back bad statements and reject stale revisions", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  let commits = 0;
  const outside = async (): Promise<never> => {
    throw Error("escaped");
  };
  const pool = new Store(
    { query: outside, exec: outside, close: outside },
    async (fn) => {
      const result = await db.transaction(fn);
      commits++;
      return result;
    },
    true,
  );
  const write = (id: number, expected: number, fail = false) =>
    submit(pool, "o", "default", async (tx, append) => {
      const row = await append({ key: "row-" + id, value: "received", expected, source: "test" });
      if (fail) await tx.query("SELECT 1/0");
      return row.revision;
    });
  const done = await Promise.allSettled([
    write(0, 0),
    write(1, 1, true),
    write(2, 1),
    write(3, 1),
    write(4, 2),
  ]);
  assert.deepEqual(
    done.map((x) => (x.status === "fulfilled" ? x.value : "error")),
    [1, "error", 2, "error", 3],
  );
  assert.equal(commits, 2);
  const state = await snapshot(db, "o");
  assert.deepEqual(state.facts.map((x) => x.key).sort(), ["row-0", "row-2", "row-4"]);
});
test("lost transaction reports no success and the scope can admit another job", async () => {
  let transaction = 0;
  const blank = { query: async () => ({ rows: [] }), exec: async () => {}, close: async () => {} };
  const pool = new Store(
    blank,
    async (fn) => {
      const v = await fn(new Store(blank));
      transaction++;
      if (transaction === 2) throw Error("commit failed");
      return v;
    },
    true,
  );
  const write = () => submit(pool, "o", "a", async () => 42);
  const results = await Promise.allSettled([write(), write(), write(), write()]);
  assert.deepEqual(
    results.map((x) => x.status),
    ["fulfilled", "rejected", "rejected", "rejected"],
  );
  assert.equal(await write(), 42);
});

test("a packed boundary validates the lock budget and never runs the following job after a failed release", async () => {
  let count = 0;
  const sent: string[] = [];
  const tx = new Store({
    query: async () => ({ rows: [] }),
    exec: async (sql) => {
      sent.push(sql);
      if (sql.startsWith("RELEASE")) throw Error("release failed");
    },
    close: async () => {},
  });
  for (const n of [0, 1.25, -1, Infinity, NaN, 2 ** 31])
    await assert.rejects(tx.beginLocalEvent(n, false), RangeError);
  assert.equal(sent.length, 0);
  const pool = new Store(
    { query: async () => ({ rows: [] }), exec: async () => {}, close: async () => {} },
    async (fn) => fn(tx),
    true,
  );
  const put = () => submit(pool, "alice", "default", async () => ++count);
  const done = await Promise.allSettled([put(), put(), put()]);
  assert.deepEqual(
    done.map((r) => r.status),
    // The first request is admitted immediately in its own transaction.
    ["fulfilled", "rejected", "rejected"],
  );
  assert.equal(count, 2);
  assert(sent[1].includes("SAVEPOINT local_event"));
  assert.equal(await put(), 3);
});
