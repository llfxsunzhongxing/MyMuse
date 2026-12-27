// Recover one failed synthetic writeHeavy cell through the real consumer.
// A recovery cannot turn an aborted measurement into an acceptance result.
import assert from "node:assert/strict";
import { createStore } from "../../apps/server/src/db.ts";
import {
  indexState,
  processOutbox,
  projectionChunks,
  reconcileProjection,
} from "../../apps/server/src/memory-projection.ts";

const [start, end, expected, remaining] = process.argv.slice(2);
const total = Number(expected),
  pending = Number(remaining);
assert(
  Number.isInteger(total) &&
    Number.isInteger(pending) &&
    pending > 0 &&
    pending <= 10000 &&
    pending <= total,
);
assert(Date.parse(end) > Date.parse(start) && Date.parse(end) - Date.parse(start) < 900000);
const url = new URL(process.env.DATABASE_URL ?? "");
assert(
  url.protocol === "postgresql:" &&
    url.hostname === "127.0.0.1" &&
    url.port === "25489" &&
    url.username === "mymuse_scale_b" &&
    url.pathname === "/mymuse_scale_b" &&
    !url.search &&
    !url.hash,
);
assert(process.env.MYMUSE_RETRIEVAL_BACKEND === "lexical");
const db = await createStore({ databaseUrl: url.toString() });
try {
  const { rows } = await db.query<{ owner: string }>(
    `SELECT DISTINCT owner FROM memory_outbox
  WHERE owner LIKE 'load-%-writeHeavy-c%-u0' AND agent_id='default' AND created_at >= $1 AND created_at < $2 LIMIT 2`,
    [start, end],
  );
  assert.equal(rows.length, 1);
  const owner = rows[0].owner,
    agent = "default";
  assert(/^load-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-writeHeavy-c(?:8|32)-u0$/.test(owner));
  const inspect = async () => {
    const {
      rows: [r],
    } = await db.query<{
      events: number;
      queued: number;
      outside: number;
      history: number;
      foreign_rows: number;
    }>(
      `
    SELECT count(*)::int AS events,count(*) FILTER(WHERE processed_at IS NULL)::int AS queued,
      count(*) FILTER(WHERE created_at < $2 OR created_at >= $3 OR agent_id<>'default'
        OR operation NOT IN ('upsert','metadata') OR last_error IS NOT NULL OR lease_token IS NOT NULL)::int AS outside,
      (SELECT count(*)::int FROM personal_events WHERE owner=$1) AS history,
      (SELECT count(*)::int FROM personal_events WHERE owner=$1 AND
        (data->>'source' IS DISTINCT FROM 'load-harness' OR agent_id<>'default')) AS foreign_rows
     FROM memory_outbox WHERE owner=$1`,
      [owner, start, end],
    );
    return r;
  };
  const original = { events: total, queued: pending, outside: 0, history: total, foreign_rows: 0 };
  assert.deepEqual(await inspect(), original);
  const before = (await indexState(db, owner, agent))?.consumed_through_revision;
  assert.equal(before, total - pending);
  const tick = performance.now();
  const result = await processOutbox(db, owner, agent, { maxEvents: pending });
  const elapsedMs = Math.round(performance.now() - tick);
  assert.equal(result.processed, pending);
  assert.equal(result.failed, 0);
  assert.equal(result.watermark, total);
  assert.deepEqual(await inspect(), { ...original, queued: 0 });
  const report = await reconcileProjection(db, owner, agent);
  assert(report.ok && !report.outboxPending);
  const rowsAfter = await projectionChunks(db, owner, agent);
  assert.equal(new Set(rowsAfter.map((row) => row.fact_key)).size, report.actual);
  const repeat = await processOutbox(db, owner, agent);
  assert.equal(repeat.processed, 0);
  assert.equal(repeat.failed, 0);
  assert.equal(repeat.watermark, total);
  console.log(
    JSON.stringify({
      kind: "aborted-load-recovery",
      total,
      before,
      pending,
      elapsedMs,
      watermark: result.watermark,
      after: report.outboxPending,
      verifiedKeys: report.actual,
      reconciled: report.ok,
      repeat: repeat.processed,
    }),
  );
} finally {
  await db.close();
}
