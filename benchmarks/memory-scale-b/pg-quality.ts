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
import { provenance } from "./pg-provenance.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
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
    "100kv4": "100000-s20261225",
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
  ...(size === "100kv4" ? ["current542"] : size === "100k" || size === "1m" ? ["scale301"] : []),
  (assisted ? "followup-" : "") + (scoped ? "scoped-" : "") + "queries-capacity-" + data + ".jsonl",
);
const contents = await readFile(file, "utf8");
type Probe = {
  owner: string;
  agentId: string;
  category: string;
  query: string;
  answerable: boolean;
  validAt: string;
  requiredEvidence: string[];
  allowedVersions: { key: string; id: string }[];
  mustExcludeVersions: { key: string }[];
};
type Ref = { ids: number[]; scores: number[]; vector: string };
const sha = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const control = JSON.parse(await readFile(process.argv[2], "utf8")) as {
  method: string;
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
// Only an explicit offline ranking diagnostic may replay a cancelled ANN read.
// A distinct mode and cancellation ledger keep it out of capacity acceptance.
const diagnostic = process.argv.includes("--rank-diagnostic");
if (diagnostic) assert(!only && !assisted && scoped && size === "1m" && n === 1200);
const owner = "local-user",
  scope = "default";
// Independent of ANN ranking, revalidate the keys actually shown, including
// ambiguous alternatives. The capacity corpus has a single version per
// business key. rNNN is imported as scoped event revision NNN.
type Evidence = { key: string; revision: number; value: string; businessId: string; from: string };
const observed: { probe: Probe; related: string[]; exact: string[]; uncertain: string[] }[] = [];
// The original panel grades only "related". Audit the alternative list
// independently. Never fill a short list with labels or with another ranking.
const trace: Array<{
  category: string;
  positive: boolean;
  abstained: boolean;
  clarify: boolean;
  direct: number;
  strict: number;
  choices: number;
  full: boolean;
  withheld: boolean;
}> = [];
async function recheck() {
  const names = [
    ...new Set(
      observed.flatMap(({ probe, related, exact, uncertain }) => [
        ...related,
        ...exact,
        ...uncertain,
        ...probe.allowedVersions.map((v) => v.key),
      ]),
    ),
  ];
  const visible = new Map<string, Evidence>();
  for (let start = 0; start < names.length; start += 256) {
    const rows = await db.query<{ data: Evidence }>(
      `
      SELECT e.data FROM memory_projection p JOIN personal_events e
        ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.fact_key=p.fact_key AND e.revision=p.revision
      WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=ANY($3::text[]) AND p.usable AND NOT p.stale
        AND p.status='active' AND p.valid_from<=statement_timestamp()
        AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
        AND e.valid_time @> statement_timestamp() AND p.vector_revision=p.revision AND p.vector_model=$4
        AND NOT EXISTS (SELECT 1 FROM personal_events newer WHERE newer.owner=e.owner
          AND newer.agent_id=e.agent_id AND newer.fact_key=e.fact_key
          AND newer.revision>e.revision AND newer.valid_time @> statement_timestamp())
    `,
      [owner, scope, names.slice(start, start + 256), control.model],
    );
    for (const { data } of rows.rows) visible.set(data.key, data);
  }
  assert.equal(names.length, visible.size, "retired, stale, missing or out-of-scope evidence");
  let checked = 0,
    wrongDay = 0,
    dayCandidates = 0,
    excludedAlternatives = 0,
    complete = 0;
  for (const { probe: q, related, exact, uncertain } of observed) {
    const label = q.allowedVersions.map((v) => {
      const r = visible.get(v.key);
      assert(
        r && /^r[0-9]+$/.test(v.id) && r.revision === Number(v.id.slice(1)),
        "wrong labeled revision",
      );
      return r;
    });
    assert.equal(q.answerable, Boolean(label.length));
    assert(
      q.requiredEvidence.every((needle) =>
        label.some((r) => r.value.includes(needle) || r.businessId === needle),
      ),
      "required evidence not found in its labeled source",
    );
    if (q.answerable && label.every((r) => related.includes(r.key))) complete++;
    assert(
      !exact.some((key) => q.mustExcludeVersions.some((v) => v.key === key)),
      "forbidden reference answer",
    );
    for (const k of uncertain)
      if (q.mustExcludeVersions.some((v) => v.key === k)) excludedAlternatives++;
    for (const k of related) {
      checked++;
      if (q.category === "specified-date") {
        dayCandidates++;
        if (visible.get(k)?.from.slice(0, 10) !== q.validAt.slice(0, 10)) wrongDay++;
      }
    }
  }
  assert.equal(wrongDay, 0, "wrong valid date in result");
  return {
    checked,
    labels: observed.length,
    distinctKeys: names.length,
    missingOrStale: 0,
    dayCandidates,
    wrongDay,
    excludedAlternatives,
    complete,
  };
}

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
  abstainedPositive: 0,
  shortDense: 0,
  forbidden: 0,
});
const groups: Record<string, ReturnType<typeof summary>> = {};
const total = summary();
const annSQL = boundedQuery(false),
  widerSQL = boundedQuery(false, true),
  exactSQL = boundedQuery(true);
let ref: Ref;
let mode: "ann" | "offline" = "ann";
let captured: number[] = [];
let count = 0;
let controlSQL = 0;
let directChecks = 0;
let widened = 0;
let cancelled = false;
const retries = { live: 0, control: 0 };
const inspect = { missed: [] as number[], wrongFirst: [] as number[], absent: [] as number[] };
let checkingControl = false;
const vectorSql = trackVectorSql(db, () => ({ index: count, control: checkingControl }));
const original = db.transaction.bind(db);
db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
  original((tx) => {
    const native = tx.query.bind(tx);
    tx.query = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      if (sql !== annSQL && sql !== exactSQL && sql !== widerSQL) return native<R>(sql, params);
      assert(params && params[1] === owner && params[2] === scope && params[3] === control.model);
      const vector = Float32Array.from(JSON.parse(String(params[0])));
      assert.equal(sha(Buffer.from(vector.buffer)), ref.vector, "query encoder drift");
      if (mode === "offline") {
        assert.equal(sql, exactSQL);
        controlSQL++;
        return { rows: ref.ids.map((revision, i) => ({ revision, score: ref.scores[i] })) as R[] };
      }
      // Only the independent full-scan parity probe runs with an offline
      // deadline. ANN and every application read retain production settings.
      if (sql === exactSQL) {
        await native("SET LOCAL statement_timeout='90s'");
        await native("SET LOCAL work_mem='48MB'");
        await native("SET LOCAL max_parallel_workers_per_gather=0");
      }
      const actual = await native<R>(sql, params).catch((error: unknown) => {
        if (
          diagnostic &&
          sql !== exactSQL &&
          error instanceof Error &&
          "code" in error &&
          error.code === "57014" &&
          error.message.includes("statement timeout")
        )
          cancelled = true;
        throw error;
      });
      if (sql === widerSQL && sql !== annSQL) widened++;
      if (sql === annSQL || sql === widerSQL)
        captured = (actual.rows as { revision: number }[]).map((r) => r.revision);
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
    build: await provenance(db, owner, scope, model),
    mode: diagnostic ? "hybrid-diagnostic" : only ? "ann" : "hybrid",
    model,
    sha: control.probes,
    at: new Date(),
  });
  for (const q of queries) {
    ref = control.results[sha(q.query)];
    assert(ref?.ids.length >= 10);
    if (count < 3 && size !== "1m" && size !== "300k") {
      // Cross-check the independent batch computation with real pgvector SQL.
      const parityStart = performance.now();
      const verified = await pgSearch(db, url, owner, scope, q.query, true);
      const top = [...verified.scores.keys()].slice(0, 10);
      const overlap = top.filter((x) => ref.ids.slice(0, 10).includes(x)).length;
      log({ stage: "parity", count, overlap, ms: performance.now() - parityStart });
      assert(overlap >= 9 && Math.abs(verified.scores.get(top[0])! - ref.scores[0]) < 1e-4);
    }
    captured = [];
    const invoke = () => suggest(db, owner, { text: q.query }, url);
    cancelled = false;
    let live = only ? undefined : await invoke();
    if (cancelled && live?.retrieval?.actionsPaused) {
      log({ stage: "timeout", path: "live", count });
      retries.live++;
      captured = [];
      cancelled = false;
      live = await invoke();
    }
    if (only) await pgSearch(db, url, owner, scope, q.query);
    else assert(live?.retrieval?.bounded && !live.retrieval.actionsPaused, "incomplete live path");
    // An exact identifier is looked up directly on both hybrid paths.
    // Still compare the dense ANN and exact top 10 on *every* probe.
    if (!only && directTerms(q.query).length) {
      assert.equal(captured.length, 0);
      checkingControl = true;
      cancelled = false;
      try {
        await pgSearch(db, url, owner, scope, q.query);
      } catch (error) {
        if (!cancelled) throw error;
        log({ stage: "timeout", path: "control", count });
        retries.control++;
        captured = [];
        cancelled = false;
        await pgSearch(db, url, owner, scope, q.query);
      } finally {
        checkingControl = false;
      }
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
    assert.equal(new Set(captured).size, captured.length, "duplicate dense fact");
    if (live && exact) {
      assert(live.related.length <= 8 && exact.related.length <= 8);
      if (q.answerable) {
        const pos = live.related.findIndex((key) => q.allowedVersions.some((v) => v.key === key));
        if (!live.related.length) inspect.absent.push(count);
        if (pos === -1) inspect.missed.push(count);
        if (pos > 0) inspect.wrongFirst.push(count);
      }
      const clarify = Boolean(live.retrieval?.clarificationRequired || live.uncertain.length);
      const position = (keys: string[]) =>
        keys.findIndex((key) => q.allowedVersions.some((v) => v.key === key)) + 1;
      const alternatives = live.uncertain.slice(0, 8);
      const ordered = live.related.length ? live.related : alternatives;
      trace.push({
        category: q.category,
        positive: q.answerable,
        abstained: live.related.length === 0,
        clarify,
        direct: position(live.related),
        strict: clarify ? 0 : position(live.related),
        choices: position(ordered),
        full: q.answerable && q.allowedVersions.every((v) => ordered.includes(v.key)),
        withheld: !live.related.length && alternatives.length > 0,
      });
      observed.push({
        probe: q,
        related: live.related,
        exact: exact.related,
        uncertain: live.uncertain,
      });
    }
    groups[q.category] ??= summary();
    for (const bucket of [total, groups[q.category]]) {
      if (captured.length < 10) bucket.shortDense++;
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
          if (!live.related.length) bucket.abstainedPositive++;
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
  const evidence = only ? undefined : await recheck();
  if (evidence) assert.equal(evidence.complete, total.completeEvidence);
  if (!only) {
    log({ stage: "ranks", version: 1, trace });
    log({ stage: "issues", zeroBased: true, ...inspect });
  }
  log({
    size,
    n,
    stage: "end",
    ...(diagnostic ? { retries } : {}),
    vectorSql: vectorSql(diagnostic),
    evidence,
    method: control.method,
    queryHash: control.probes,
    model: control.model,
    directChecks,
    widened,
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
