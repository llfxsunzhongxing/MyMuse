// A private transaction masks the first N nearest chunks. Neither the
// corpus nor the production index is updated. The temp copy has no ANN
// index, so differences come only from the candidate cutoff and join.
import assert from "node:assert/strict";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { boundedQuery, pgSearch, preparePg } from "../../apps/server/src/pg-memory.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert.equal(new URL(databaseUrl).pathname, "/mymuse_capacity10k");
assert.equal(process.env.MYMUSE_PG_BOUNDED, "on");
assert.equal(process.env.MYMUSE_PG_INDEX, "ivfflat");
process.env.MYMUSE_PG_CANDIDATES = "128";
const db = await createStore({ databaseUrl });
const owner = "local-user",
  scope = "default";
const text = "工作安排是否还有更新？";
try {
  const model = await preparePg(db, url);
  const start = db.transaction.bind(db);
  let cutoff = 160,
    widths: number[] = [];
  const denied = new Set<number>();
  db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
    start(async (tx) => {
      const raw = tx.query.bind(tx);
      await raw(
        "CREATE TEMP TABLE memory_projection ON COMMIT DROP AS SELECT * FROM public.memory_projection WHERE owner=$1 AND agent_id=$2",
        [owner, scope],
      );
      await raw(
        "CREATE TEMP TABLE memory_chunks ON COMMIT DROP AS SELECT * FROM public.memory_chunks WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3",
        [owner, scope, model],
      );
      await raw("ANALYZE pg_temp.memory_chunks");
      await raw("ANALYZE pg_temp.memory_projection");
      let injected = false;
      tx.query = async <R = Record<string, unknown>>(q: string, p?: unknown[]) => {
        const width =
          q === boundedQuery(true)
            ? 0
            : q === boundedQuery(false)
              ? 128
              : q === boundedQuery(false, true)
                ? 256
                : -1;
        if (width < 0) return raw<R>(q, p);
        widths.push(width);
        if (!injected) {
          injected = true;
          assert(p);
          denied.clear();
          const masked = await raw<{ revision: number }>(
            `UPDATE pg_temp.memory_projection SET usable=false,stale=true
         WHERE revision IN (SELECT revision FROM pg_temp.memory_chunks
         WHERE embedding IS NOT NULL ORDER BY subvector(embedding,1,512)::halfvec(512) <=> $1::halfvec(512) LIMIT $2) RETURNING revision`,
            [p[0], cutoff],
          );
          for (const row of masked.rows) denied.add(row.revision);
        }
        return raw<R>(q, p);
      };
      return fn(tx);
    });
  const run = async (exact: boolean) => {
    widths = [];
    const result = await pgSearch(db, url, owner, scope, text, exact);
    assert.deepEqual(widths, exact ? [0] : [128, 256]);
    for (const k of result.scores.keys()) assert(!denied.has(k));
    return result;
  };
  const wider = await run(false);
  const truth = await run(true);
  assert(!wider.incomplete && wider.scores.size >= 10);
  const expected = new Set([...truth.scores.keys()].slice(0, 10));
  assert.equal(expected.size, 10);
  assert([...wider.scores.keys()].slice(0, 10).every((id) => expected.has(id)));
  cutoff = 320;
  const blocked = await run(false);
  assert(blocked.incomplete && blocked.scores.size === 0);
  const deep = await run(true);
  assert.equal(deep.scores.size, 128);
  console.log(
    JSON.stringify({
      stage: "end",
      masked: [160, 320],
      widths: [128, 256],
      exactSizes: [truth.scores.size, deep.scores.size],
      widenedCount: wider.scores.size,
      top10Agreement: true,
      exhaustedPaused: blocked.incomplete,
      forbidden: 0,
    }),
  );
} finally {
  await db.close();
}
