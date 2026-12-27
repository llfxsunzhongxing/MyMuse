import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStore } from "../../apps/server/src/db.ts";
import {
  advanceWatermark,
  indexState,
  processOutbox,
  reconcileProjection,
} from "../../apps/server/src/memory-projection.ts";
import { BackgroundLockError } from "../../apps/server/src/memory-write-queue.ts";
import { coordinateBackgroundMemory, remember, snapshot } from "../../apps/server/src/personal.ts";

// Only the private synthetic fixture. Never accept a production URL.
const url = new URL(process.env.DATABASE_URL ?? "");
assert(
  url.protocol === "postgresql:" &&
    url.hostname === "127.0.0.1" &&
    url.port === "25489" &&
    url.pathname === "/mymuse_scale_b" &&
    url.username === "mymuse_scale_b" &&
    !url.hash &&
    !url.search &&
    process.env.MYMUSE_RETRIEVAL_BACKEND === "lexical",
);
const db = await createStore({ databaseUrl: url.href });
try {
  const owner = "watermark-probe-" + randomUUID();
  const agent = "test";
  const write = (expected: number) => ({
    agentId: agent,
    expected,
    key: "状态",
    value: "版本" + (expected + 1),
    source: "isolated-probe",
  });
  const first = await remember(db, owner, write(0));
  assert.equal(first.revision, 1);
  const applied = await processOutbox(db, owner, agent);
  assert.equal(applied.watermark, 1);
  let stage = "ready";
  let committed = 0;
  let action: "blocked" | "ok" = "ok";
  await db.transaction(async (tx) => {
    const previous = await advanceWatermark(tx, owner, agent);
    assert.equal(previous, 1);
    // Hold the same row a consumer is updating. The writer must not move
    // its watermark or commit a partial event when it is cancelled.
    try {
      await coordinateBackgroundMemory(db, owner, agent, async (writer, save) => {
        await writer.query("SET LOCAL lock_timeout='250ms'");
        const original = writer.query.bind(writer);
        writer.query = async <T>(sql: string, params?: unknown[]) => {
          stage = sql.includes("INSERT INTO memory_index_state")
            ? "init"
            : sql.includes("INSERT INTO personal_events")
              ? "append"
              : sql.includes("INSERT INTO memory_projection")
                ? "project"
                : "other";
          return original<T>(sql, params);
        };
        await save(write(1));
      });
      committed++;
    } catch (e) {
      if (!(e instanceof BackgroundLockError && e.phase === "transaction")) throw e;
      action = "blocked";
    }
  });
  const initial = await snapshot(db, owner, agent);
  assert.equal(initial.revision, 1 + committed);
  assert.equal((await indexState(db, owner, agent))?.consumed_through_revision, 1);
  if (!committed) await remember(db, owner, write(1));
  const final = await processOutbox(db, owner, agent);
  assert.equal(final.processed, 1);
  assert.equal(final.watermark, 2);
  const check = await reconcileProjection(db, owner, agent);
  assert(check.ok && check.actual === 1 && !check.outboxPending);
  assert.equal((await processOutbox(db, owner, agent)).processed, 0);
  assert.equal((await snapshot(db, owner, agent)).revision, 2);
  console.log(
    JSON.stringify({
      action,
      stage,
      committed,
      watermark: final.watermark,
      verified: check.actual,
    }),
  );
  if (process.argv.includes("--expect-init-timeout")) {
    assert.equal(action, "blocked");
    assert.equal(stage, "init");
  } else {
    assert.equal(action, "ok", "A consumer advancing the watermark must not block an append");
    assert.equal(committed, 1);
  }
} finally {
  await db.close();
}
