import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { localOutboxWaiter, notifyCommittedFact } from "../apps/server/src/outbox-wake.ts";
import { remember } from "../apps/server/src/personal.ts";

test("one notification for a burst, only the same store, reusable after timer and abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = {} as Store,
    peer = {} as Store;
  const a = new AbortController(),
    b = new AbortController();
  const first = localOutboxWaiter(db, a.signal);
  const second = localOutboxWaiter(db, b.signal);
  const counts = [0, 0];
  const one = first(300).then(() => counts[0]++);
  assert.throws(() => first(300), /already waiting/);
  notifyCommittedFact(peer);
  t.mock.timers.tick(299);
  await Promise.resolve();
  assert.deepEqual(counts, [0, 0]);
  notifyCommittedFact(db);
  await one;
  for (let i = 0; i < 300; i++) notifyCommittedFact(db);
  await Promise.all([first(300).then(() => counts[0]++), second(300).then(() => counts[1]++)]);
  assert.deepEqual(counts, [2, 1]);
  const timer = first(300).then(() => counts[0]++);
  const aborted = second(300).then(() => counts[1]++);
  t.mock.timers.tick(299);
  await Promise.resolve();
  assert.deepEqual(counts, [2, 1]);
  b.abort();
  await aborted;
  t.mock.timers.tick(1);
  await timer;
  assert.deepEqual(counts, [3, 2]);
  const last = first(300);
  notifyCommittedFact(db);
  await last;
  a.abort();
  await first(300);
  await localOutboxWaiter(peer, a.signal)(300);
});

test("a committed fact wakes the local worker, a rejected revision cannot", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const stop = new AbortController();
  t.after(() => stop.abort());
  const wait = localOutboxWaiter(db, stop.signal);
  const data = { key: "地点", value: "北馆", expected: 0 };
  let wakes = 0;
  const notified = wait(60000).then(() => wakes++);
  await assert.rejects(remember(db, "a", { ...data, expected: 1 }), { status: 409 });
  assert.equal(wakes, 0);
  await remember(db, "a", data);
  await notified;
  const observed = await db.query<{ n: number }>(
    "SELECT count(*)::int n FROM memory_outbox WHERE owner='a' AND processed_at IS NULL",
  );
  assert.equal(observed.rows[0].n, 1);
  assert.equal(wakes, 1);
});
