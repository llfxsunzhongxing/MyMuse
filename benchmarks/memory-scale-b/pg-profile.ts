import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { boundedMode } from "../../apps/server/src/pg-bounded.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert.equal(boundedMode(), "on");
assert.equal(process.env.MYMUSE_RETRIEVAL_BACKEND, "pgvector");
const size = new URL(databaseUrl).pathname.replace("/mymuse_capacity", "");
const directory = process.env.MYMUSE_SCALE_ROOT ?? "D:/MyMuse-work/memory-scale-b";
const data = (
  {
    "10k": "10000-s20261219",
    "100k": "100000-s20261220",
    "300k": "300000-s20261219",
    "1m": "1000000-s20261221",
  } as Record<string, string>
)[size];
const file = join(
  directory,
  "corpus",
  ...(size === "100k" || size === "1m" ? ["scale301"] : []),
  (process.argv.includes("--assisted") ? "followup-" : "") + "queries-capacity-" + data + ".jsonl",
);
const contents = await readFile(file, "utf8");
type Probe = {
  category: string;
  query: string;
  answerable: boolean;
  allowedVersions: { key: string }[];
  mustExcludeVersions: { key: string }[];
};

const db = await createStore({ databaseUrl });
const t0 = performance.now();
const log = (data: Record<string, unknown>) =>
  console.log(JSON.stringify({ ms: Math.round(performance.now() - t0), ...data }));
type NodePlan = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: NodePlan[];
  "Plan Rows"?: number;
};
function describe(p: NodePlan): string[] {
  return [
    (p["Index Name"] ?? p["Relation Name"] ?? p["Node Type"]) +
      "/" +
      p["Node Type"] +
      "~" +
      p["Plan Rows"],
    ...(p.Plans ?? []).flatMap(describe),
  ];
}
function inspect(client: Store) {
  const native = client.query.bind(client);
  client.query = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
    const started = performance.now();
    const stage = sql.includes("WITH hits")
      ? "merge"
      : sql.includes("pool AS MATERIALIZED")
        ? "vector"
        : sql.includes(" AS instant")
          ? "window"
          : sql.includes(" AS missing")
            ? "coverage"
            : sql.includes("personal_events")
              ? "events"
              : sql.includes("memory_projection")
                ? "projection"
                : sql.includes("SET LOCAL")
                  ? "config"
                  : "other";
    try {
      const response = await native<R>(sql, params);
      const elapsed = performance.now() - started;
      if (elapsed > 20 || stage === "vector" || stage === "merge") {
        let plan: string[] | undefined;
        if (elapsed > 120 && /^(WITH|SELECT)/.test(sql.trim()) && !sql.includes(";")) {
          const result = await native<{ "QUERY PLAN": { Plan: NodePlan }[] }>(
            "EXPLAIN (FORMAT JSON) " + sql,
            params,
          );
          plan = describe(result.rows[0]["QUERY PLAN"][0].Plan).filter((x) =>
            /Scan|Limit|Hash Join/.test(x),
          );
        }
        log({ stage, queryMs: Math.round(elapsed), rows: response.rows?.length, plan });
      }
      return response;
    } catch (error) {
      log({
        stage,
        queryMs: Math.round(performance.now() - started),
        code: (error as { code?: string }).code,
        failed: true,
      });
      throw error;
    }
  };
}
inspect(db);
const original = db.transaction.bind(db);
db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
  original((tx) => {
    inspect(tx);
    return fn(tx);
  });
try {
  await preparePg(db, url);
  log({ stage: "ready" });
  const all: Probe[] = contents
    .trim()
    .split(/\r?\n/)
    .map((row) => JSON.parse(row));
  const k = Number(process.env.MYMUSE_BENCH_SAMPLES ?? 16);
  assert(k >= 1 && k <= 100);
  for (const [i, q] of all.slice(0, k).entries()) {
    log({ stage: "probe", index: i, category: q.category });
    const began = performance.now();
    const r = await suggest(db, "local-user", { text: q.query }, url);
    log({
      stage: "response",
      category: q.category,
      elapsed: Math.round(performance.now() - began),
      fields: r.related.length,
      degraded: r.retrieval?.degraded,
    });
  }
} finally {
  await db.close();
}
