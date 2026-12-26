import assert from "node:assert/strict";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { coordinateMemoryWrite } from "../apps/server/src/memory-write-queue.ts";
import { failureRecorder } from "../scripts/memory-scale-b/load-failure.ts";

test("failed load cells only expose a fixed set of categories, counts and timing", () => {
  const diag = failureRecorder();
  assert.deepEqual(diag.summary(), {});
  diag.record("read", Object.assign(new Error("private details"), { code: "40P01" }), 1.2);
  diag.record("write", new AppError("private transaction", 503), 5.8);
  diag.record("consumer", { code: "secret-marker", stack: "private data" }, 12);
  diag.record("consumer", null, 2);
  const saved = diag.summary();
  diag.record("consumer", new Error("sensitive"), 101);
  assert.deepEqual(saved, {
    "read/deadlock": { count: 1, maxMs: 1 },
    "write/application": { count: 1, maxMs: 6 },
    "consumer/unknown": { count: 2, maxMs: 12 },
  });
  assert.deepEqual(diag.summary()["consumer/unknown"], { count: 3, maxMs: 101 });
});

test("queue limits stay failures and are distinguishable after a timed-out batch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = {} as Store;
  const diag = failureRecorder();
  let open!: () => void;
  const busy = coordinateMemoryWrite(
    db,
    "owner",
    "agent",
    () =>
      new Promise<void>((resolve) => {
        open = resolve;
      }),
  );
  let calls = 0;
  const wait = () =>
    coordinateMemoryWrite(db, "owner", "agent", async () => {
      calls++;
    });
  const timed = Array.from({ length: 63 }, () =>
    assert.rejects(wait(), (error: unknown) => {
      assert(error instanceof AppError && error.status === 503);
      diag.record("write", error, 5000);
      return true;
    }),
  );
  await assert.rejects(wait(), (error: unknown) => {
    assert(error instanceof AppError && error.status === 503);
    diag.record("write", error, 0);
    return true;
  });
  t.mock.timers.tick(5001);
  await Promise.all(timed);
  open();
  await busy;
  assert.equal(calls, 0);
  assert.deepEqual(diag.summary(), {
    "write/queue-full": { count: 1, maxMs: 0 },
    "write/queue-wait": { count: 63, maxMs: 5000 },
  });
  await wait();
  assert.equal(calls, 1);
});
