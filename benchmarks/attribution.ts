import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MYMUSE_EMBEDDED_DB = "true";

const { createStore } = await import("../apps/server/src/db.ts");
const directory = await mkdtemp(join(tmpdir(), "mymuse-attribution-"));
const store = await createStore({ dataDir: join(directory, "postgres") });
const started = performance.now();
const total = 8000;
const concurrency = 50;

async function insert(index: number) {
  const id = crypto.randomUUID();
  const agent = `agent-${index % 20}`;
  await store.query(
    `INSERT INTO audit_events(
      id,owner,agent_id,actor_spiffe_id,origin,human_request_id,action,resource,
      policy_version,trace_id,result,detail)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
    [
      id,
      "local-user",
      agent,
      `spiffe://mymuse.local/agent/${agent}`,
      "agent",
      `request-${index}`,
      `action-${index % 37}`,
      `resource-${index}`,
      "2026-10-policy-v1",
      `${index.toString(16).padStart(32, "0")}`,
      "succeeded",
      "{}",
    ],
  );
}

for (let start = 0; start < total; start += concurrency) {
  await Promise.all(
    Array.from({ length: Math.min(concurrency, total - start) }, (_, offset) =>
      insert(start + offset),
    ),
  );
}

const coverage = await store.query<{ covered: string; total: string }>(
  `SELECT
    count(*) FILTER (WHERE actor_spiffe_id LIKE 'spiffe://%'
      AND origin IN ('human','agent','scheduled')
      AND human_request_id<>'' AND policy_version<>'' AND trace_id<>'')::text AS covered,
    count(*)::text AS total
   FROM audit_events`,
);
const covered = Number(coverage.rows[0]?.covered ?? 0);
const count = Number(coverage.rows[0]?.total ?? 0);
const elapsedMs = performance.now() - started;
const report = {
  kind: "attribution-concurrency",
  mode: "embedded-test-database",
  requested: total,
  inserted: count,
  concurrency,
  attributionCoverage: covered / Math.max(1, count),
  elapsedMs: Math.round(elapsedMs * 100) / 100,
  actionsPerSecond: Math.round((count / elapsedMs) * 100000) / 100,
  host: process.platform,
};
const output = join(import.meta.dirname, "..", ".data", "benchmarks");
await mkdir(output, { recursive: true });
await writeFile(join(output, "attribution.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await store.close();
await rm(directory, { recursive: true, force: true });
