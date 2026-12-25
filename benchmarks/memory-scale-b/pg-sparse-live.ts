// Scope selection on an actual pgvector database. The fixture is entirely synthetic.
import { strict as assert } from "node:assert";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { boundedMode } from "../../apps/server/src/pg-bounded.ts";
import {
  boundedQuery,
  pgSearch,
  planForScope,
  preparePg,
  sparseQuery,
} from "../../apps/server/src/pg-memory.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert.match(new URL(databaseUrl).pathname, /^\/mymuse_capacity100k(?:v4)?$/);
assert.equal(boundedMode(), "on");
assert.equal(process.env.MYMUSE_PG_INDEX, "ivfflat");
const db = await createStore({ databaseUrl });
const owner = "bait-user",
  agent = "bait-agent";
const orig = db.transaction.bind(db);
let exactInvocations = 0;
const cpu = performance.now();
try {
  const model = await preparePg(db, url);
  const primary = await planForScope(db, "local-user", "default", model);
  const small = await planForScope(db, owner, agent, model);
  const other = await planForScope(db, "local-user", agent, model);
  assert(!primary.exact && small.exact && other.exact);
  const { rows } = await db.query<{ revision: number; label: string }>(
    `
    SELECT p.revision, left(e.data->>'value',65) AS label
      FROM memory_projection p JOIN personal_events e USING(owner,agent_id,fact_key,revision)
      WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable AND NOT p.stale
        AND p.vector_revision=p.revision AND p.vector_model=$3
      ORDER BY p.revision`,
    [owner, agent, model],
  );
  assert.equal(rows.length, 100);
  const keys = new Set(rows.map((r) => r.revision));
  const ms: number[] = [];
  let common = 0,
    comparisons = 0,
    first = 0;
  db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
    orig((tx) => {
      const raw = tx.query.bind(tx);
      tx.query = async <R = Record<string, unknown>>(q: string, params?: unknown[]) => {
        if (q !== sparseQuery) return raw<R>(q, params);
        exactInvocations++;
        assert(params && params[3] === model);
        const began = performance.now();
        const got = await raw<R>(q, params);
        if (params[1] === owner && params[2] === agent) {
          ms.push(performance.now() - began);
          const control = await raw<{ revision: number }>(boundedQuery(true), params);
          const wanted = new Set(control.rows.slice(0, 10).map((r) => r.revision));
          assert.equal(wanted.size, 10);
          const top = (got.rows as { revision: number }[]).slice(0, 10);
          assert.equal(top.length, 10);
          common += top.filter((r) => wanted.has(r.revision)).length;
          comparisons++;
        }
        return got;
      };
      return fn(tx);
    });
  for (const { label, revision } of rows) {
    const result = await pgSearch(db, url, owner, agent, label);
    assert(!result.incomplete);
    assert.equal(result.scores.size, 100);
    assert([...result.scores.keys()].every((id) => keys.has(id)));
    first += Number(result.scores.keys().next().value === revision);
  }
  for (const [user, scope] of [
    [owner, "default"],
    ["local-user", agent],
    ["never-synthetic", agent],
  ]) {
    assert.equal((await pgSearch(db, url, user, scope, rows[0].label)).scores.size, 0);
  }
  assert.equal(exactInvocations, 103);
  assert.equal(common, 1000);
  assert.equal(comparisons, 100);
  ms.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      stage: "end",
      queries: rows.length,
      scopeKeys: keys.size,
      primary,
      small,
      exactInvocations,
      filteredSqlP95Ms: ms[94],
      recall: common / 1000,
      first,
      otherScopes: 3,
      forbidden: 0,
      seconds: (performance.now() - cpu) / 1000,
    }),
  );
} finally {
  await db.close();
}
