import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { processOutbox } from "../apps/server/src/memory-projection.ts";
import { remember } from "../apps/server/src/personal.ts";

test("fact retraction prunes every model and generation only in the target scope", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const index = await db.query<{ indexdef: string }>(
    "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='memory_chunks' AND indexname='memory_chunks_fact_scope'",
  );
  assert.equal(index.rows.length, 1);
  assert.match(index.rows[0].indexdef, /USING btree \(owner, agent_id, fact_key\)$/);
  const owner = "retract-user";
  const agent = "default";
  const key = "work-address";
  await remember(db, owner, { key, value: "active", expected: 0 });
  assert.equal((await processOutbox(db, owner, agent)).failed, 0);
  // An old model and a replacement generation can coexist during a rebuild.
  await db.query(
    `INSERT INTO memory_chunks
       (owner, agent_id, fact_key, model_fingerprint, generation, revision, chunk_no, content_hash)
     VALUES ($1,$2,$3,'old',1,1,0,'one'), ($1,$2,$3,'new',2,1,0,'two'),
            ($1,$2,$3,'new',2,1,1,'three'), ($1,'other',$3,'old',1,1,0,'sibling'),
            ('other',$2,$3,'old',1,1,0,'user'), ($1,$2,'another','new',2,1,0,'neighbor')`,
    [owner, agent, key],
  );
  await remember(db, owner, { key, value: "withdrawn", expected: 1, status: "retracted" });
  const result = await processOutbox(db, owner, agent);
  assert.equal(result.failed, 0);
  assert.ok(result.processed > 0);
  assert.equal((await processOutbox(db, owner, agent)).processed, 0);
  const { rows } = await db.query<{ content_hash: string }>(
    "SELECT content_hash FROM memory_chunks ORDER BY content_hash",
  );
  assert.deepEqual(
    rows.map((r) => r.content_hash),
    ["neighbor", "sibling", "user"],
  );
});
