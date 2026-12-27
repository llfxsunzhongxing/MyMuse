// Read from stdin in each fixed checkout so imports resolve to that checkout.
// EXPLAIN ANALYZE runs only in READ ONLY transactions. No query text or facts leave Node.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { Store } from "./apps/server/src/db.ts";
import { boundedCandidates } from "./apps/server/src/pg-lookup.ts";
import { retrievalDigest } from "./benchmarks/memory-scale-b/pg-provenance.ts";

const hash = (v) => createHash("sha256").update(v).digest("hex");
const uri = new URL(process.env.MYMUSE_CAPACITY_PG);
assert(
  uri.protocol === "postgresql:" &&
    uri.username === "mymuse_scale_b" &&
    uri.hostname === "127.0.0.1" &&
    uri.port === "25489" &&
    uri.pathname === "/mymuse_capacity1m" &&
    !uri.search &&
    !uri.hash,
);
const source = readFileSync(process.env.PROBE_QUESTIONS);
const reference = readFileSync(process.env.PROBE_REFERENCE);
const exact = JSON.parse(reference);
assert.equal(await retrievalDigest(), process.env.PROBE_APP);
assert.equal(hash(source), process.env.PROBE_DIGEST);
assert.equal(exact.probes, hash(source));
assert.equal(exact.assisted, false);
assert.equal(exact.scoped, true);
assert.equal(exact.scale, "1m");
const items = source
  .toString()
  .trim()
  .split(/\r?\n/)
  .map((s) => JSON.parse(s));
assert.equal(items.length, 1200);
const client = new pg.Client({
  connectionString: uri.href,
  connectionTimeoutMillis: 5000,
  query_timeout: 9000,
});
let item;
let report;
const query = async (sql, args = []) => {
  if (!sql.includes("candidate AS MATERIALIZED")) return client.query(sql, args);
  assert.equal(report, undefined);
  // Substitute only the vector pool that would have been fetched on a real query.
  // No labels are consulted and the SELECT results cannot reach a ranker.
  const params = args.slice();
  if (
    params.length >= 6 &&
    params[3] === item.query &&
    params[4]?.[0]?.startsWith("#") &&
    Array.isArray(params[5]) &&
    params[5].length === 0
  ) {
    params[5] = exact.results[hash(item.query)].ids.slice(0, 128);
  }
  const r = await client.query(
    `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`,
    params,
  );
  const stats = r.rows[0]["QUERY PLAN"][0];
  let removed = 0;
  let global = false;
  const visit = (node) => {
    if (node["Index Name"] === "memory_published_globally") {
      global = true;
      removed += (node["Rows Removed by Filter"] ?? 0) * node["Actual Loops"];
    }
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(stats.Plan);
  // Only the timestamp of the live snapshot is expected to change.
  assert.equal(params[0], "local-user");
  assert.equal(params[1], "default");
  assert(Number.isFinite(Date.parse(params[2])));
  report = {
    params: hash(JSON.stringify(params.slice(3))),
    global,
    removed,
    micros: Math.round(1000 * stats["Execution Time"]),
    reads: stats.Plan["Shared Read Blocks"],
    hits: stats.Plan["Shared Hit Blocks"],
  };
  return { rows: [] };
};
const db = new Store(
  { query },
  async (run) => {
    await client.query("BEGIN READ ONLY");
    try {
      return await run(new Store({ query }, undefined, true));
    } finally {
      await client.query("ROLLBACK");
    }
  },
  true,
);
const results = [];
await client.connect();
try {
  await client.query("SET default_transaction_read_only=on");
  await client.query("SET statement_timeout='3500ms'");
  const r = await client.query(
    "SELECT pg_postmaster_start_time()=$1::timestamptz AS ok,current_database() db,current_user usr," +
      "(SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) peers",
    [process.env.PROBE_BOOT],
  );
  const t = r.rows[0];
  assert(t.ok && t.db === "mymuse_capacity1m" && t.usr === "mymuse_scale_b" && t.peers === 0);
  for (let j = 0; j < 200; j++) {
    const index = j < 100 ? j : j + 200;
    item = items[index];
    assert(item.owner === "scale-user" && item.agentId === "default");
    report = undefined;
    await boundedCandidates(
      db,
      "local-user",
      "default",
      item.query,
      undefined,
      async () => item.query,
    );
    if (report) results.push({ index, ...report });
  }
} finally {
  await client.end();
}
console.log(JSON.stringify({ reference: hash(reference), results }));
