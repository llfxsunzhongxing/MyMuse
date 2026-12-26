import assert from "node:assert/strict";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { coordinateMemoryWrite } from "../apps/server/src/memory-write-queue.ts";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}
test("refreshing writers queue in order, scoped by database, owner and agent", async () => {
  const db = {} as Store;
  const run = (n: number) => coordinateMemoryWrite(db, "a", "base", async () => arr.push(n));
  const arr: number[] = [];
  const lock = gate();
  const first = coordinateMemoryWrite(db, "a", "base", async () => {
    await lock.wait;
    throw Error("lost connection");
  });
  const a = run(1),
    b = run(2);
  for (const [d, u, agent] of [
    [db, "b", "base"],
    [db, "a", "other"],
    [{} as Store, "a", "base"],
  ] as const) {
    await coordinateMemoryWrite(d, u, agent, async () => arr.push(0));
  }
  assert.deepEqual(arr, [0, 0, 0]);
  const check = assert.rejects(first, /lost connection/);
  lock.open();
  await Promise.all([a, b, check]);
  await run(3);
  assert.deepEqual(arr, [0, 0, 0, 1, 2, 3]);
});
test("backpressure and timeout never execute an abandoned write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = {} as Store,
    lock = gate();
  let calls = 0;
  const first = coordinateMemoryWrite(db, "a", "b", () => lock.wait);
  const work = () =>
    coordinateMemoryWrite(db, "a", "b", async () => {
      calls++;
    });
  const queued = Array.from({ length: 63 }, () =>
    assert.rejects(work(), { status: 503, message: /超时/ }),
  );
  await assert.rejects(work(), { status: 503, message: /已满/ });
  t.mock.timers.tick(5001);
  await Promise.all(queued);
  const next = work();
  lock.open();
  await Promise.all([first, next]);
  assert.equal(calls, 1);
});

test("a late timer cannot admit an expired write or strand the next writer", async (t) => {
  // Block the timer phase, as when a busy event loop resumes after the deadline.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 40;
  t.mock.method(performance, "now", () => now);
  const db = {} as Store;
  const lock = gate();
  const order: string[] = [];
  const first = coordinateMemoryWrite(db, "scope", "worker", () => lock.wait);
  const queued = (key: string) =>
    coordinateMemoryWrite(db, "scope", "worker", async () => order.push(key));
  const expired = assert.rejects(queued("late"), { status: 503, message: /超时/ });
  now += 4990;
  const valid = queued("valid");
  now += 10;
  lock.open();
  await Promise.all([first, expired, valid]);
  t.mock.timers.tick(10000);
  await queued("fresh");
  assert.deepEqual(order, ["valid", "fresh"]);
});
