// Explicit, bounded failure injection. Never give this a daily database URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStore } from "../../apps/server/src/db.ts";
import { AppError } from "../../apps/server/src/errors.ts";
import { coordinateMemoryWrite } from "../../apps/server/src/memory-write-queue.ts";
import { remember, snapshot } from "../../apps/server/src/personal.ts";
import { failureRecorder } from "./load-failure.ts";

const target = new URL(process.env.DATABASE_URL ?? "");
assert(
  target.protocol === "postgresql:" &&
    target.hostname === "127.0.0.1" &&
    ["25489", "55489"].includes(target.port) &&
    target.pathname === "/mymuse_scale_b" &&
    target.username === "mymuse_scale_b" &&
    !target.search &&
    !target.hash,
);
const db = await createStore({ databaseUrl: target.href });
const owner = "queue-probe-" + randomUUID();
try {
  const record = failureRecorder();
  const started = performance.now();
  let abandoned = 0;
  const append = async (agentId: string, value: string) => {
    const state = await snapshot(db, owner, agentId);
    return remember(db, owner, { agentId, key: "排队验证", value, expected: state.revision });
  };
  // Hold a real write behind a deliberately stalled predecessor in the same
  // scope. No fake timer, increased timeout or cross-tenant DB lock.
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = coordinateMemoryWrite(db, owner, "busy", async () => {
    await blocked;
    return append("busy", "队首任务");
  });
  const count = 31;
  const checks = Array.from({ length: count }, async () => {
    const before = performance.now();
    try {
      await coordinateMemoryWrite(db, owner, "busy", async () => {
        abandoned++;
        return append("busy", "过期任务");
      });
      assert.fail("abandoned write executed");
    } catch (e) {
      assert(e instanceof AppError && e.status === 503);
      record.record("write", e, performance.now() - before);
    }
  });
  // Release even if a future queue implementation fails to enforce its deadline.
  const guard = setTimeout(release, 9000);
  let parallelMs = 0;
  try {
    const parallel = coordinateMemoryWrite(db, owner, "other", () => append("other", "独立任务"));
    await Promise.all([
      ...checks,
      parallel.then((row) => {
        assert.equal(row.revision, 1);
        parallelMs = performance.now() - started;
      }),
    ]);
  } finally {
    clearTimeout(guard);
    release();
    await first;
  }
  assert.equal(abandoned, 0);
  assert.equal(record.summary()["write/queue-wait"]?.count, count);
  assert(parallelMs < 5000);
  const next = await coordinateMemoryWrite(db, owner, "busy", () => append("busy", "恢复后"));
  assert.equal(next.revision, 2);
  const state = await snapshot(db, owner, "busy");
  assert.equal(state.revision, 2);
  assert.equal(state.facts[0].value, "恢复后");
  const {
    rows: [audit],
  } = await db.query<{ events: number; outbox: number; wrong: number }>(
    `
    SELECT count(*)::int AS events,
      (SELECT count(*)::int FROM memory_outbox WHERE owner=$1) AS outbox,
      count(*) FILTER(WHERE data->>'value'='过期任务')::int AS wrong
    FROM personal_events WHERE owner=$1`,
    [owner],
  );
  assert.deepEqual(audit, { events: 3, outbox: 3, wrong: 0 });
  console.log(
    JSON.stringify({
      kind: "queue-wait-injection",
      concurrency: 32,
      abandoned,
      failures: record.summary(),
      recoveredRevision: next.revision,
      parallelMs,
      ...audit,
    }),
  );
} finally {
  await db.close();
}
