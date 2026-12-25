// Live, synthetic-only integration drill. Use live_service.py with a fresh
// throwaway database. Never point it at the day-to-day server.
import assert from "node:assert/strict";
import { createStore } from "../../apps/server/src/db.ts";
import {
  processOutbox,
  validateGenerationSwitch,
} from "../../apps/server/src/memory-projection.ts";
import { remember } from "../../apps/server/src/personal.ts";
import { incrementalLegacyScan } from "../../apps/server/src/pg-bootstrap.ts";
import {
  beginCopy,
  cancelCopy,
  copyPage,
  publishCopy,
  retirePage,
  servingGeneration,
} from "../../apps/server/src/pg-generation.ts";
import { pgSearch, preparePg, readyForTask } from "../../apps/server/src/pg-memory.ts";

const destination = new URL(process.env.MYMUSE_CAPACITY_PG ?? "");
assert(
  destination.hostname === "127.0.0.1" &&
    destination.port === "25489" &&
    destination.protocol === "postgresql:" &&
    destination.username === "mymuse_scale_b" &&
    /^\/mymuse_semantic[0-9]{3,5}$/.test(destination.pathname) &&
    !destination.search &&
    !destination.hash,
);
const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert(
  process.env.MYMUSE_PG_BOUNDED === "on" && process.env.MYMUSE_RETRIEVAL_BACKEND === "pgvector",
);
const open = () => createStore({ databaseUrl: destination.href });
let db = await open();
const owner = "fiction-generation",
  agent = "default";
const began = performance.now();
const time = () => Math.round(performance.now() - began);
try {
  const model = await preparePg(db, url);
  const target = { owner, agent, model, generation: 2 };
  const options = { modelFingerprint: model, chunkVersion: 2, embeddingUrl: url, maxEvents: 100 };
  const flush = async () => {
    const result = await processOutbox(db, owner, agent, options);
    assert.equal(result.failed, 0);
    assert(await readyForTask(db, owner, agent));
  };
  const check = async (revisions: number[]) => {
    for (const exact of [true, false]) {
      const result = await pgSearch(db, url, owner, agent, "虚构集散地点和项目记录", exact);
      assert(!result.incomplete);
      assert.deepEqual(
        [...result.scores.keys()].sort((a, b) => a - b),
        revisions,
      );
    }
  };
  const current = () => servingGeneration(db, owner, agent, model);
  const edit = async (
    key: string,
    value: string,
    expected: number,
    status: "active" | "retracted" = "active",
  ) => {
    await remember(db, owner, { key, value, status, expected });
  };
  await edit("虚构集散地点", "合成站台甲", 0);
  await edit("项目资料", "测试分段".repeat(80), 1);
  await edit("项目记录", "虚构事项", 2);
  await flush();
  await assert.rejects(beginCopy(db, { ...target, previous: 7 }), /Unexpected active generation/);
  const marker = await beginCopy(db, target);
  assert.equal(marker.initial_revision, 3);
  assert.equal((await copyPage(db, target, 1)).cursor, 1);
  await assert.rejects(publishCopy(db, target), /Unfinished/);
  await assert.rejects(beginCopy(db, { ...target, generation: 1 }), /active generation/);
  await assert.rejects(beginCopy(db, { ...target, generation: 3 }), /not current/);
  await assert.rejects(beginCopy(db, { ...target, model: "a".repeat(64) }), /Source unavailable/);
  assert.equal(await current(), 1);
  await check([1, 2, 3]);
  const start = time();
  await db.close();
  db = await open();
  assert.equal(await preparePg(db, url), model);
  const after = await beginCopy(db, target);
  assert.equal(after.cursor_revision, 1);
  const restartMs = time() - start;
  await edit("虚构集散地点", "合成站台乙", 3);
  await edit("新到记录", "虚构增量", 4);
  assert(!(await readyForTask(db, owner, agent)));
  await flush();
  await check([2, 3, 4, 5]);
  await copyPage(db, target, 8);
  await assert.rejects(publishCopy(db, target), /Reconcile/);
  assert.equal((await copyPage(db, target)).copied, 2);
  assert.equal((await copyPage(db, target)).ready, true);
  const drop = await db.query(
    `DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2
    AND generation=2 AND revision=2 AND chunk_no=1 RETURNING revision`,
    [owner, agent],
  );
  assert.equal(drop.rows.length, 1);
  assert(await readyForTask(db, owner, agent));
  await assert.rejects(publishCopy(db, target), /Reconcile/);
  assert.equal((await copyPage(db, target)).copied, 1);
  // Reject an equal-count shadow copy with a corrupted value as well.
  await db.query(
    `UPDATE memory_chunks SET embedding=(SELECT embedding FROM memory_chunks
      WHERE owner=$1 AND agent_id=$2 AND revision=5 AND generation=1 LIMIT 1)
    WHERE owner=$1 AND agent_id=$2 AND generation=2 AND revision=4`,
    [owner, agent],
  );
  await assert.rejects(publishCopy(db, target), /Reconcile/);
  assert.equal((await copyPage(db, target)).copied, 1);
  assert.equal((await copyPage(db, target)).ready, true);
  const first = await publishCopy(db, target);
  assert.equal(first.verified, 4);
  assert.equal(await current(), 2);
  await check([2, 3, 4, 5]);
  await edit("项目记录", "虚构撤销", 5, "retracted");
  await edit("虚构集散地点", "合成站台丙", 6);
  await flush();
  await check([2, 5, 7]);
  assert((await validateGenerationSwitch(db, owner, agent, { ...options, generation: 2 })).ok);
  const rollback = { ...target, generation: 1 };
  await beginCopy(db, rollback);
  await copyPage(db, rollback);
  await edit("新到记录", "虚构新修改", 7);
  await assert.rejects(publishCopy(db, rollback), /Source unavailable/);
  await flush();
  assert.equal((await copyPage(db, rollback)).copied, 1);
  assert.equal((await copyPage(db, rollback)).ready, true);
  const second = await publishCopy(db, rollback);
  assert.equal(second.verified, 3);
  assert.equal(await current(), 1);
  await check([2, 7, 8]);
  await assert.rejects(retirePage(db, rollback), /active generation/);
  await beginCopy(db, target);
  await copyPage(db, target, 1);
  await assert.rejects(retirePage(db, target), /being built/);
  const cancelled = await cancelCopy(db, target);
  assert.deepEqual(cancelled, { discarded: 2, active: 1 });
  await assert.rejects(publishCopy(db, target), /not current/);
  let removed = 0;
  for (let i = 0; i < 12; i++) {
    const page = await retirePage(db, target, 1);
    removed += page.removed;
    if (page.done) break;
  }
  assert(removed >= 3);
  assert.equal((await retirePage(db, target)).removed, 0);
  await check([2, 7, 8]);
  const checkpoint = await incrementalLegacyScan(db);
  assert.deepEqual(checkpoint, { full: false, revisions: 0 });
  await db.query("DELETE FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND revision=7", [
    owner,
    agent,
  ]);
  assert(!(await readyForTask(db, owner, agent)));
  const repaired = await incrementalLegacyScan(db);
  assert.deepEqual(repaired, { full: false, revisions: 1 });
  assert(!(await readyForTask(db, owner, agent)));
  await flush();
  await check([2, 7, 8]);
  await db.query(
    "DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND revision=2 AND chunk_no=1 AND generation=1",
    [owner, agent],
  );
  assert(!(await readyForTask(db, owner, agent)));
  assert.equal(await preparePg(db, url), model);
  await flush();
  await check([2, 7, 8]);
  const audit = await incrementalLegacyScan(db, true);
  assert.deepEqual(audit, { full: true, revisions: 0 });
  const sibling = await pgSearch(db, url, "not-owner", agent, "虚构集散地点");
  assert.equal(sibling.scores.size, 0);
  console.log(
    JSON.stringify({
      synthetic: true,
      restartMs,
      cursor: after.cursor_revision,
      revisionAtStart: after.initial_revision,
      first,
      second,
      cancelled,
      checkpoint,
      repaired,
      audit,
      removed,
      ms: time(),
      passed: true,
    }),
  );
} finally {
  await db.close();
}
