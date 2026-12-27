// Four independent writer pools contend for the same synthetic stream.
// Only idempotent background samples can reread on a rejected version.
// No API, human approval, external effect or provider credential is involved.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createStore } from "../../apps/server/src/db.ts";
import { AppError } from "../../apps/server/src/errors.ts";
import {
  processOutbox,
  projectionChunks,
  reconcileProjection,
} from "../../apps/server/src/memory-projection.ts";
import { coordinateMemoryWrite } from "../../apps/server/src/memory-write-queue.ts";
import { remember, snapshot } from "../../apps/server/src/personal.ts";

const target = new URL(process.env.DATABASE_URL ?? "");
assert(
  target.protocol === "postgresql:" &&
    target.hostname === "127.0.0.1" &&
    target.port === "25489" &&
    target.pathname === "/mymuse_scale_b" &&
    target.username === "mymuse_scale_b" &&
    process.env.MYMUSE_RETRIEVAL_BACKEND === "lexical" &&
    !target.search &&
    !target.hash,
);
const workers = 4,
  lanes = 8,
  samples = 16,
  total = workers * lanes * samples;
const scope = "concurrent";
const db = await createStore({ databaseUrl: target.href });
type Receipt = { saved: number; conflicts: number; peakAttempts: number; initialConflict: boolean };
const key = (id: number, lane: number) => `采样-${id}-${lane}`;
const value = (id: number, lane: number, step: number) => `${key(id, lane)}-${step}`;

async function write(owner: string, id: number) {
  const result: Receipt = { saved: 0, conflicts: 0, peakAttempts: 0, initialConflict: false };
  await Promise.all(
    Array.from({ length: lanes }, async (_, lane) => {
      for (let step = 0; step < samples; step++) {
        for (let attempt = 1; ; attempt++) {
          const initial = lane === 0 && step === 0 && attempt === 1;
          try {
            await coordinateMemoryWrite(db, owner, scope, async () => {
              const expected = initial ? 0 : (await snapshot(db, owner, scope)).revision;
              const saved = await remember(db, owner, {
                agentId: scope,
                key: key(id, lane),
                value: value(id, lane, step),
                source: "synthetic-contention",
                expected,
              });
              assert.equal(saved.revision, expected + 1);
            });
            result.saved++;
            result.peakAttempts = Math.max(result.peakAttempts, attempt);
            break;
          } catch (error) {
            if (!(error instanceof AppError && error.status === 409 && attempt < 32)) throw error;
            if (initial) result.initialConflict = true;
            result.conflicts++;
            // Back off outside our local queue. Never try the rejected revision again.
            await delay(Math.min(100, 2 ** Math.min(7, attempt)) + id + lane);
          }
        }
      }
    }),
  );
  return result;
}

async function exercise() {
  const owner = `parallel-probe-${randomUUID()}`;
  const options = { windowsHide: true, signal: AbortSignal.timeout(120_000) };
  const children = Array.from({ length: workers }, (_, id) =>
    fork(new URL(import.meta.url), [owner, String(id)], options),
  );
  let finished = false;
  try {
    const ready = children.map(async (child) => {
      const [hello] = await once(child, "message");
      assert.equal(hello, "ready");
    });
    const results = children.map(async (child) => {
      let receipt: Receipt | undefined;
      child.on("message", (data) => {
        if (typeof data === "object" && data !== null) receipt = data as Receipt;
      });
      const [code] = await once(child, "exit");
      assert.equal(code, 0);
      assert(receipt && receipt.saved === samples * lanes);
      return receipt;
    });
    const writers = Promise.all(results).finally(() => {
      finished = true;
    });
    await Promise.race([
      Promise.all(ready),
      writers.then(() => {
        throw Error("No start barrier");
      }),
    ]);
    const start = performance.now();
    for (const child of children) child.send("start");
    async function consume() {
      let count = 0;
      for (;;) {
        const batch = await processOutbox(db, owner, scope, { maxEvents: 32 });
        assert.equal(batch.failed, 0);
        count += batch.processed;
        if (batch.processed === 0) {
          if (finished) return count;
          await delay(10);
        }
      }
    }
    const [receipts, left, right] = await Promise.all([writers, consume(), consume()]);
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(receipts.filter((v) => v.initialConflict).length, workers - 1);
    const check = await processOutbox(db, owner, scope);
    assert.equal(check.processed, 0);
    assert.equal(check.failed, 0);
    assert.equal(check.watermark, total);
    assert.equal(left + right, total);
    const { rows } = await db.query<{ revision: number; k: string; v: string; ok: boolean }>(
      `SELECT revision,fact_key k,data->>'value' v,
         (known_at > coalesce(lag(known_at) over(order by revision),'-infinity') AND agent_id=$2
           AND data->>'source'='synthetic-contention') ok FROM personal_events WHERE owner=$1 ORDER BY revision`,
      [owner, scope],
    );
    assert.equal(rows.length, total);
    const progress = new Map<string, number>();
    for (const [i, row] of rows.entries()) {
      assert(row.ok && row.revision === i + 1);
      const step = progress.get(row.k) ?? 0;
      assert.equal(row.v, `${row.k}-${step}`);
      progress.set(row.k, step + 1);
    }
    for (let id = 0; id < workers; id++)
      for (let l = 0; l < lanes; l++) assert.equal(progress.get(key(id, l)), samples);
    const audit = await reconcileProjection(db, owner, scope);
    assert(audit.ok && audit.actual === lanes * workers && !audit.outboxPending);
    const chunks = await projectionChunks(db, owner, scope);
    assert.equal(chunks.length, lanes * workers);
    assert.equal(new Set(chunks.map((c) => c.fact_key)).size, lanes * workers);
    const {
      rows: [stats],
    } = await db.query<{ n: number; bad: number }>(
      `SELECT count(*)::int n,count(*) FILTER(WHERE agent_id<>$2 OR attempts<>1
         OR processed_at IS NULL OR lease_token IS NOT NULL OR last_error IS NOT NULL)::int bad
         FROM memory_outbox WHERE owner=$1`,
      [owner, scope],
    );
    assert.deepEqual(stats, { n: total, bad: 0 });
    return {
      kind: "independent-writers-v1",
      workers,
      lanes,
      samples,
      total,
      elapsedMs,
      conflicts: receipts.reduce((n, r) => n + r.conflicts, 0),
      initialRejected: workers - 1,
      peakAttempts: Math.max(...receipts.map((v) => v.peakAttempts)),
      consumers: [left, right],
      watermark: check.watermark,
      replayed: check.processed,
      verifiedKeys: audit.actual,
      invalidAcks: stats.bad,
    };
  } finally {
    finished = true;
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill();
  }
}

try {
  if (process.send) {
    const [owner, worker] = process.argv.slice(2);
    assert(/^parallel-probe-[0-9a-f-]{36}$/.test(owner) && /^[0-3]$/.test(worker));
    const start = once(process, "message");
    process.send("ready");
    assert.equal((await start)[0], "start");
    process.send(await write(owner, Number(worker)));
  } else console.log(JSON.stringify(await exercise()));
} finally {
  await db.close();
}
