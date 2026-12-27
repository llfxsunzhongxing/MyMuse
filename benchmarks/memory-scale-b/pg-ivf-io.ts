// Read-only IVFFlat I/O diagnosis. Not a substitute for an application run.
// EXPLAIN contains constants (including the vector); export counters only.
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { publicationModel } from "../../apps/server/src/pg-bounded.ts";
import { boundedQuery } from "../../apps/server/src/pg-memory.ts";
import { internalJson, runtimeSpiffeId } from "../../apps/server/src/service-client.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const endpoint = process.env.MYMUSE_BENCH_URL!;
const root = process.env.MYMUSE_SCALE_ROOT!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint));
const url = new URL(databaseUrl);
assert(url.port === "25489" && url.pathname === "/mymuse_capacity1m");
assert.equal(process.env.MYMUSE_PG_INDEX, "ivfflat");
assert.equal(process.env.MYMUSE_PG_PROBES, "48");
assert.equal(process.env.MYMUSE_PG_CANDIDATES, "128");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const raw = await readFile(
  join(root, "corpus", "scale301", "scoped-queries-capacity-1000000-s20261221.jsonl"),
  "utf8",
);
const ref = JSON.parse(await readFile(join(root, "reports", "oracle548.json"), "utf8"));
assert(ref.scoped && !ref.assisted && ref.scale === "1m" && ref.samples === 1200);
assert.equal(sha(raw), ref.probes);
const questions = raw.trim().split(/\r?\n/);
assert.equal(questions.length, 1200);
// Include the previously cancelled paraphrase, independent sentinels and a
// systematic sample. Deduplicate by ordinal, never by the observed latency.
const ids = [
  ...new Set([
    960,
    201,
    302,
    903,
    0,
    49,
    125,
    1170,
    ...Array.from({ length: 42 }, (_, i) => i * 29),
  ]),
];
const vectors: string[] = [];
for (const i of ids) {
  const q = JSON.parse(questions[i]);
  assert(q.owner === "scale-user" && q.agentId === "default");
  const r = await internalJson<{ model: string; vectors: number[][] }>(
    endpoint,
    "/v1/memory/embed",
    {
      traceId: randomUUID(),
      spiffeId: runtimeSpiffeId(),
      timeoutMs: 3500,
      body: { texts: [q.query], query: true },
    },
  );
  assert.equal(r.status, 200);
  assert.equal(publicationModel(r.body.model), ref.model);
  const vector = Float32Array.from(r.body.vectors[0]);
  assert.equal(vector.length, 512);
  assert.equal(sha(Buffer.from(vector.buffer)), ref.results[sha(q.query)].vector);
  vectors.push(JSON.stringify(r.body.vectors[0]));
}
type Plan = {
  "Index Name"?: string;
  "Shared Read Blocks": number;
  "I/O Read Time": number;
  "Temp Written Blocks": number;
  "Actual Rows": number;
  Plans?: Plan[];
};
function usesIvf(plan: Plan): boolean {
  return plan["Index Name"] === "memory_bounded_ivf" || !!plan.Plans?.some(usesIvf);
}
const sql = boundedQuery(false);
const client = new pg.Client({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5000,
  options: "-c default_transaction_read_only=on -c statement_timeout=3500",
});
try {
  await client.connect();
  await client.query("SET track_io_timing=on");
  await client.query("SET ivfflat.probes=48");
  await client.query("SET ivfflat.iterative_scan='relaxed_order'");
  console.log(
    JSON.stringify({
      stage: "start",
      cohort: sha(ids.join(",")),
      size: ids.length,
      statement: sha(sql),
      revision: process.env.MYMUSE_BENCH_REVISION,
      model: ref.model,
      source: ref.probes,
    }),
  );
  for (let pass = 0; pass < 4; pass++) {
    for (const [slot, vector] of vectors.entries()) {
      try {
        const query = await client.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, [
          vector,
          "local-user",
          "default",
          ref.model,
        ]);
        const result = query.rows[0]["QUERY PLAN"][0];
        const plan: Plan = result.Plan;
        assert(usesIvf(plan) && plan["Actual Rows"] >= 10);
        console.log(
          JSON.stringify({
            stage: "query",
            pass,
            slot,
            ms: result["Execution Time"],
            readMs: plan["I/O Read Time"] ?? 0,
            blocks: plan["Shared Read Blocks"],
            temp: plan["Temp Written Blocks"],
          }),
        );
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "57014")) throw error;
        // Count the cancellation and continue to the next slot. No retry.
        console.log(JSON.stringify({ stage: "query", pass, slot, cancelled: true }));
      }
    }
  }
  console.log(JSON.stringify({ stage: "end" }));
} finally {
  await client.end();
}
