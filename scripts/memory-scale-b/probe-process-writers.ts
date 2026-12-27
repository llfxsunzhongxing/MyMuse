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
import { settleGoal } from "../../apps/server/src/goal-receipts.ts";
import {
  processOutbox,
  projectionChunks,
  reconcileProjection,
} from "../../apps/server/src/memory-projection.ts";
import { coordinateMemoryWrite } from "../../apps/server/src/memory-write-queue.ts";
import {
  type AppendLocalFact,
  coordinateBackgroundMemory,
  remember,
  snapshot,
} from "../../apps/server/src/personal.ts";
import type { ActionProposal } from "../../packages/domain/src/index.ts";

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
const ordered = process.argv.at(-1) === "--ordered";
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
            const commit = async (tx: typeof db, append: AppendLocalFact) => {
              const expected = initial ? 0 : (await snapshot(tx, owner, scope)).revision;
              const saved = await append({
                agentId: scope,
                key: key(id, lane),
                value: value(id, lane, step),
                source: "synthetic-contention",
                expected,
              });
              assert.equal(saved.revision, expected + 1);
            };
            if (ordered) await coordinateBackgroundMemory(db, owner, scope, commit);
            else
              await coordinateMemoryWrite(db, owner, scope, () =>
                commit(db, (raw) => remember(db, owner, raw)),
              );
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

// Exercise the actual pool bound, including the checkout that becomes ready
// only after we returned 503. A leaked client prevents the second barrier.
async function saturatePool() {
  let abandoned = 0;
  let waitMs = 0;
  for (const pass of [1, 2]) {
    let active = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holders = Array.from({ length: 5 }, () =>
      db.transaction(async () => {
        active++;
        await gate;
      }, performance.now() + 3000),
    );
    const done = Promise.allSettled(holders);
    try {
      const limit = performance.now() + 3500;
      while (active < 5 && performance.now() < limit) await delay(10);
      assert.equal(active, 5);
      if (pass === 1) {
        const started = performance.now();
        await assert.rejects(
          db.transaction(async () => {
            abandoned++;
          }, started + 250),
          { status: 503, message: /连接超时/ },
        );
        waitMs = Math.round(performance.now() - started);
        assert(waitMs >= 200 && waitMs < 2500);
      }
    } finally {
      release();
      const results = await done;
      assert(results.every((r) => r.status === "fulfilled"));
    }
  }
  assert.equal(abandoned, 0);
  return { waitMs, abandoned, reacquired: 5 };
}

// Repair only a simulated persisted receipt, with no connected provider.
// Two different pools must see exactly one completed version. A newer human
// edit must be retained even if the older receipt is redelivered.
async function receipts(second: typeof db) {
  for (const changed of [false, true]) {
    const owner = "receipt-probe-" + randomUUID();
    const initial = { expected: 0, layer: "goal", key: "核对资料", value: "核对周报" };
    await remember(db, owner, initial);
    const old = await snapshot(db, owner);
    const action: ActionProposal = {
      id: randomUUID(),
      title: "模拟回执",
      kind: "email.send",
      data: {},
      status: "succeeded",
      hash: randomUUID(),
      createdAt: old.at,
      expiresAt: old.at,
      result: "Saved to local sent mail · synthetic-receipt",
      fulfillment: { key: initial.key, value: initial.value, revision: 1 },
      personal: { agentId: "default", stamp: old.stamp },
    };
    if (changed) await remember(db, owner, { ...initial, expected: 1, value: "核对月报" });
    await db.put(owner, "actions", action);
    const responses = await Promise.all(
      [db, second, second, db].map((pool) => settleGoal(pool, owner, action)),
    );
    const expected = changed ? "review" : "completed";
    assert.deepEqual(responses, [expected, expected, expected, expected]);
    assert.equal(
      (await second.get<ActionProposal>(owner, "actions", action.id))?.settlement,
      expected,
    );
    const state = await snapshot(second, owner);
    assert.equal(state.revision, 2);
    assert.equal(state.facts[0].value, changed ? "核对月报" : "核对周报");
    assert.equal(state.facts[0].status, changed ? "active" : "done");
    const result = await processOutbox(second, owner, "default");
    assert.equal(result.watermark, 2);
    assert.equal(result.failed, 0);
    assert.equal((await processOutbox(db, owner, "default")).processed, 0);
  }
  return { callers: 8, completedOnce: 1, preservedEdit: 1, replayed: 0 };
}

// Use two pools. The JS queue alone cannot serialize them. While another
// process holds the scope, another agent must be able to make progress.
async function blockedScope() {
  const second = await createStore({ databaseUrl: target.href });
  const owner = `blocked-probe-${randomUUID()}`;
  let locked!: () => void, release!: () => void;
  const waiting = new Promise<void>((ok) => {
    locked = ok;
  });
  const releaseGate = new Promise<void>((ok) => {
    release = ok;
  });
  let expiredCalls = 0;
  const held = coordinateBackgroundMemory(db, owner, scope, async () => {
    locked();
    await releaseGate;
  });
  try {
    await Promise.race([waiting, held]);
    const first = performance.now();
    const rejected = assert.rejects(
      coordinateBackgroundMemory(second, owner, scope, async (_tx, append) => {
        expiredCalls++;
        return append({ agentId: scope, key: "样本", value: "过期", expected: 0 });
      }),
      { status: 503, message: /超时/ },
    );
    const other = await coordinateBackgroundMemory(second, owner, "other", async (_tx, append) =>
      append({ agentId: "other", key: "样本", value: "完成", expected: 0 }),
    );
    const independentMs = Math.round(performance.now() - first);
    await rejected;
    const waitedMs = Math.round(performance.now() - first);
    release();
    await held;
    assert.equal(other.revision, 1);
    assert.equal(expiredCalls, 0);
    assert(independentMs < 4500 && waitedMs >= 4800 && waitedMs < 9000);
    const saved = await coordinateBackgroundMemory(second, owner, scope, (_tx, append) =>
      append({ agentId: scope, key: "样本", value: "已恢复", expected: 0 }),
    );
    assert.equal(saved.revision, 1);
    const {
      rows: [audit],
    } = await db.query<{ n: number; bad: number }>(
      `SELECT count(*)::int n,count(*) FILTER (WHERE data->>'value'='过期')::int bad
       FROM personal_events WHERE owner=$1`,
      [owner],
    );
    assert.deepEqual(audit, { n: 2, bad: 0 });
    for (const agent of [scope, "other"]) {
      const out = await processOutbox(db, owner, agent);
      assert.equal(out.processed, 1);
      assert.equal(out.failed, 0);
      assert.equal(out.watermark, 1);
    }
    const pool = await saturatePool();
    const repair = await receipts(second);
    return {
      independentMs,
      waitedMs,
      expiredCalls,
      recovered: saved.revision,
      ...audit,
      pool,
      repair,
    };
  } finally {
    release();
    await held.finally(() => second.close());
  }
}

async function exercise() {
  const owner = `parallel-probe-${randomUUID()}`;
  const options = { windowsHide: true, signal: AbortSignal.timeout(120_000) };
  const children = Array.from({ length: workers }, (_, id) =>
    fork(new URL(import.meta.url), [owner, String(id), ...(ordered ? ["--ordered"] : [])], options),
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
    if (ordered)
      assert.equal(
        receipts.reduce((n, r) => n + r.conflicts, 0),
        workers - 1,
      );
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
      ordered,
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
  } else {
    const pressure = ordered ? await blockedScope() : undefined;
    console.log(JSON.stringify({ ...(await exercise()), pressure }));
  }
} finally {
  await db.close();
}
