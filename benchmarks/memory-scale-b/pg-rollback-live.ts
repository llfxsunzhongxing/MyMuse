// Exercise rollback with an existing large, synthetic scope. No vector
// consumer, model, credentials service or external transport is needed.
import assert from "node:assert/strict";
import { createStore } from "../../apps/server/src/db.ts";
import { SnapshotLimitError, snapshot } from "../../apps/server/src/personal.ts";
import { pgEnabled } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { databaseUrl } from "./pg-sandbox.ts";

assert(/^\/mymuse_capacity(300k|1m)$/.test(new URL(databaseUrl).pathname));
assert.equal(process.env.MYMUSE_RETRIEVAL_DISABLED, "true");
assert(!pgEnabled());
const db = await createStore({ databaseUrl });
const owner = "local-user",
  scope = "default";
const start = performance.now();
let calls = 0;
const api = async () => {
  calls++;
  throw Error("unexpected model call");
};
try {
  const labels = await db.query<{ key: string; number: string }>(
    `
   SELECT p.fact_key AS key,e.data->>'businessId' AS number
   FROM memory_projection p JOIN personal_events e USING(owner,agent_id,revision,fact_key)
   WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable AND p.revision<128
     AND e.data->>'businessId' IS NOT NULL ORDER BY p.revision LIMIT 8`,
    [owner, scope],
  );
  assert.equal(labels.rows.length, 8);
  const durations: number[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  let served = 0;
  for (const { key, number } of labels.rows) {
    const began = performance.now();
    const result = await suggest(
      db,
      owner,
      { text: "请查找编号 " + number + " 对应的记录。", expandQuery: true },
      undefined,
      api,
    );
    durations.push(performance.now() - began);
    assert(
      result.retrieval?.bounded &&
        result.retrieval.degraded &&
        result.retrieval.incomplete &&
        result.retrieval.actionsPaused &&
        result.retrieval.mode === "lexical",
    );
    assert(result.related.includes(key), "known key unavailable on rollback");
    assert(result.related.every((k) => result.uncertain.includes(k)));
    assert.equal(result.vectorRecall, false);
    served++;
  }
  const needle = labels.rows[0];
  const sibling = await suggest(db, owner, {
    agentId: "other",
    text: "请查找编号 " + needle.number + " 对应的记录。",
  });
  assert.equal(sibling.related.length, 0);
  const other = await suggest(db, "missing-user", {
    text: "请查找编号 " + needle.number + " 对应的记录。",
  });
  assert.equal(other.related.length, 0);
  await assert.rejects(snapshot(db, owner, scope, undefined, undefined, true), SnapshotLimitError);
  await assert.rejects(suggest(db, owner, { text: "我搬到了另一条路" }), SnapshotLimitError);
  await assert.rejects(
    suggest(db, owner, { text: "临时限制", semantic: true }),
    SnapshotLimitError,
  );
  assert.equal(calls, 0);
  console.log(
    JSON.stringify({
      stage: "end",
      scale: new URL(databaseUrl).pathname.split("capacity")[1],
      served,
      blocked: 3,
      siblingHits: sibling.related.length,
      foreignHits: other.related.length,
      expansionCalls: calls,
      heapDeltaMiB: (process.memoryUsage().heapUsed - heapBefore) / 2 ** 20,
      rssMiB: process.memoryUsage().rss / 2 ** 20,
      meanMs: durations.reduce((a, b) => a + b, 0) / served,
      maxMs: Math.max(...durations),
      seconds: (performance.now() - start) / 1000,
    }),
  );
} finally {
  await db.close();
}
