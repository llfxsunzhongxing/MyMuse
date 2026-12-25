// Exact comparison uses a separate exhaustive scan, never the ANN output.
// Only this offline harness interposes the oracle instead of repeating a full
// scan per query. The complete application path is timed in pg-capacity-http.ts.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { boundedMode, directTerms } from "../../apps/server/src/pg-bounded.ts";
import { boundedQuery, pgSearch, preparePg } from "../../apps/server/src/pg-memory.ts";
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
const assisted = process.argv.includes("--assisted");
const scoped = process.argv.includes("--scoped");
const suite = (scoped ? "scoped" : "original") + (assisted ? "-assisted" : "");
const file = join(
  directory,
  "corpus",
  ...(size === "100k" || size === "1m" ? ["scale301"] : []),
  (assisted ? "followup-" : "") + (scoped ? "scoped-" : "") + "queries-capacity-" + data + ".jsonl",
);
const contents = await readFile(file, "utf8");
type Probe = {
  owner: string;
  agentId: string;
  category: string;
  query: string;
  answerable: boolean;
  allowedVersions: { key: string }[];
  mustExcludeVersions: { key: string }[];
};
type Ref = { ids: number[]; scores: number[]; vector: string };
const sha = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const control = JSON.parse(await readFile(process.argv[2], "utf8")) as {
  model: string;
  probes: string;
  assisted?: boolean;
  scoped?: boolean;
  facts: number;
  scale: string;
  results: Record<string, Ref>;
  samples: number;
};
assert.equal(size, control.scale);
assert.equal(!!control.assisted, assisted);
assert.equal(!!control.scoped, scoped);
assert.equal(sha(contents), control.probes);
const n = Number(process.env.MYMUSE_BENCH_SAMPLES ?? control.samples);
assert(n <= control.samples && n >= 8);
const queries: Probe[] = contents
  .trim()
  .split(/\r?\n/)
  .slice(0, n)
  .map((line) => JSON.parse(line));
assert(
  queries.every((item) => item.owner === "scale-user" && item.agentId === "default"),
  "foreign scope in probe list, audit the corpus and use --scoped",
);
const db = await createStore({ databaseUrl });
const log = (o: unknown) => console.log(JSON.stringify(o));
const start = performance.now();
const only = process.argv.includes("--ann-only");
const owner = "local-user",
  scope = "default";
const summary = () => ({
  n: 0,
  common: 0,
  denominator: 0,
  answerable: 0,
  hit: 0,
  first: 0,
  completeEvidence: 0,
  exactComplete: 0,
  empty: 0,
  mrr: 0,
  exact: 0,
  ambiguous: 0,
  negative: 0,
  negativeSuggestions: 0,
  forbidden: 0,
});
const groups: Record<string, ReturnType<typeof summary>> = {};
const total = summary();
const annSQL = boundedQuery(false),
  exactSQL = boundedQuery(true);
let ref: Ref;
let mode: "ann" | "offline" = "ann";
let captured: number[] = [];
let count = 0;
let controlSQL = 0;
let directChecks = 0;
const original = db.transaction.bind(db);
db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
  original((tx) => {
    const native = tx.query.bind(tx);
    tx.query = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      if (sql !== annSQL && sql !== exactSQL) return native<R>(sql, params);
      assert(params && params[1] === owner && params[2] === scope && params[3] === control.model);
      const vector = Float32Array.from(JSON.parse(String(params[0])));
      assert.equal(sha(Buffer.from(vector.buffer)), ref.vector, "query encoder drift");
      if (mode === "offline") {
        assert.equal(sql, exactSQL);
        controlSQL++;
        return { rows: ref.ids.map((revision, i) => ({ revision, score: ref.scores[i] })) as R[] };
      }
      const actual = await native<R>(sql, params);
      if (sql === annSQL) captured = (actual.rows as { revision: number }[]).map((r) => r.revision);
      return actual;
    };
    return fn(tx);
  });
try {
  const model = await preparePg(db, url);
  assert.equal(model, control.model);
  const {
    rows: [check],
  } = await db.query<{ n: number }>(
    `SELECT count(*)::int n FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND vector_model=$3 AND revision=vector_revision`,
    [owner, scope, model],
  );
  assert.equal(check.n, control.facts);
  log({
    size,
    n,
    stage: "start",
    mode: only ? "ann" : "hybrid",
    model,
    sha: control.probes,
    at: new Date(),
  });
  for (const q of queries) {
    ref = control.results[sha(q.query)];
    assert(ref?.ids.length >= 10);
    if (count < 3 && size !== "1m" && size !== "300k") {
      // Cross-check the independent batch computation with real pgvector SQL.
      const verified = await pgSearch(db, url, owner, scope, q.query, true);
      const top = [...verified.scores.keys()].slice(0, 10);
      const overlap = top.filter((x) => ref.ids.slice(0, 10).includes(x)).length;
      log({ stage: "parity", count, overlap });
      assert(overlap >= 9 && Math.abs(verified.scores.get(top[0])! - ref.scores[0]) < 1e-4);
    }
    captured = [];
    const invoke = () => suggest(db, owner, { text: q.query }, url);
    const live = only ? undefined : await invoke();
    if (only) await pgSearch(db, url, owner, scope, q.query);
    else assert(live?.retrieval?.bounded && !live.retrieval.actionsPaused, "incomplete live path");
    // An exact identifier is looked up directly on both hybrid paths.
    // Still compare the dense ANN and exact top 10 on *every* probe.
    if (!only && directTerms(q.query).length) {
      assert.equal(captured.length, 0);
      await pgSearch(db, url, owner, scope, q.query);
      directChecks++;
    }
    mode = "offline";
    process.env.MYMUSE_RETRIEVAL_BACKEND = "exact";
    const exact = only ? undefined : await invoke();
    if (!only)
      assert(
        exact?.retrieval?.bounded && !exact.retrieval.actionsPaused,
        "incomplete reference path",
      );
    process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
    mode = "ann";
    const target = ref.ids.slice(0, 10);
    const common = captured.slice(0, 10).filter((id) => target.includes(id)).length;
    groups[q.category] ??= summary();
    for (const bucket of [total, groups[q.category]]) {
      bucket.common += common;
      bucket.denominator += target.length;
      bucket.n++;
      if (live && exact) {
        const rank = (keys: string[]) =>
          keys.findIndex((k) => q.allowedVersions.some((v) => v.key === k));
        const pos = rank(live.related);
        if (live.uncertain.length) bucket.ambiguous++;
        if (!live.related.length) bucket.empty++;
        if (q.answerable) {
          bucket.answerable++;
          if (q.allowedVersions.every((v) => live.related.includes(v.key)))
            bucket.completeEvidence++;
          if (q.allowedVersions.every((v) => exact.related.includes(v.key))) bucket.exactComplete++;
          if (pos >= 0) {
            bucket.hit++;
            bucket.mrr += 1 / (1 + pos);
          }
          if (pos === 0) bucket.first++;
          if (rank(exact.related) >= 0) bucket.exact++;
        } else {
          bucket.negative++;
          if (live.related.length) bucket.negativeSuggestions++;
        }
        if (live.related.some((k) => q.mustExcludeVersions.some((v) => v.key === k)))
          bucket.forbidden++;
      }
    }
    assert.equal(total.forbidden, 0, "forbidden evidence");
    count++;
    if (count % 100 === 0)
      log({ count, common: total.common, elapsed: (performance.now() - start) / 1000 });
  }
  if (!only) assert.equal(controlSQL + directChecks, count);
  log({
    size,
    n,
    stage: "end",
    directChecks,
    candidates: process.env.MYMUSE_PG_CANDIDATES ?? "128",
    suite,
    unique: new Set(queries.map((q) => q.query)).size,
    index: process.env.MYMUSE_PG_INDEX ?? "hnsw",
    probes: process.env.MYMUSE_PG_PROBES ?? "48",
    width: process.env.MYMUSE_PG_EF_SEARCH ?? "1000",
    total,
    groups,
    recall: total.common / total.denominator,
    loss: total.answerable ? (total.exact - total.hit) / total.answerable : null,
    seconds: (performance.now() - start) / 1000,
  });
} finally {
  await db.close();
}
