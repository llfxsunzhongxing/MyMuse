// Supplement, not a replacement for the frozen 1,200-question suite.
// Match a note using only its effective date, topic and a short non-ID quote.
// Sample BEFORE running retrieval. Never select by rank, success or uniqueness.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import type { Fact } from "../../apps/server/src/personal.ts";
import { boundedMode, directTerms } from "../../apps/server/src/pg-bounded.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { type ReviewInput, reviewDateAbstentions } from "./pg-clue-review.ts";
import { provenance } from "./pg-provenance.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert.equal(boundedMode(), "on");
assert.equal(process.env.MYMUSE_RETRIEVAL_BACKEND, "pgvector");
const size = new URL(databaseUrl).pathname.slice("/mymuse_capacity".length);
assert(size === "100kv4" || size === "1m");
const [directory, stem, limit] =
  size === "100kv4"
    ? (["current542", "100000-s20261225", 100000] as const)
    : (["scale301", "1000000-s20261221", 1000000] as const);
const file = join(
  process.env.MYMUSE_SCALE_ROOT ?? "D:/MyMuse-work/memory-scale-b",
  "corpus",
  directory,
  "scoped-queries-capacity-" + stem + ".jsonl",
);
const original = (await readFile(file, "utf8")).trim().split(/\r?\n/);
assert.equal(original.length, 1200);
const skip = new Set<string>();
for (const line of original) {
  const q = JSON.parse(line);
  for (const version of [...q.allowedVersions, ...q.mustExcludeVersions]) skip.add(version.key);
}
const owner = "local-user",
  scope = "default";
const sample = 150;
const sha = (value: string) => createHash("sha256").update(value).digest();
const occupied = process.argv.slice(2).includes("--occupied");
const baseline = "B-clues-20261226-v1";
const suite = occupied ? "B-clues-occupied-20261226-v1" : baseline;
type Row = { key: string; topic: string; quote: string; day: string };
function candidates(source: string, length: number) {
  return Array.from(
    { length },
    (_, i) => (sha(source + "|" + size + "|" + i).readUInt32BE() % limit) + 1,
  );
}

// The easy counterfactual has no records at all. In this second panel,
// verify an alternative date with a different, active fact on the *same*
// subject and prove the original quotation is absent there. Scan the day
// independently of the retrieval index and before calling either ranker.
async function occupiedDays(db: Store, pool: Row[]) {
  const used = new Set<string>();
  const items: Row[] = [];
  const wrong: string[] = [];
  let collisions = 0;
  let checked = 0;
  const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  for (const f of pool) {
    if (used.has(f.key)) continue;
    const other = pool.find((b) => b.topic === f.topic && b.day !== f.day && !used.has(b.key));
    if (!other) continue;
    // Do not retry an easier day for an ambiguous sample.
    used.add(f.key);
    used.add(other.key);
    const { rows } = await db.query<{ data: Fact }>(
      `
      SELECT e.data FROM memory_projection p JOIN personal_events e
        ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.revision=p.revision
        AND e.fact_key=p.fact_key
      WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable
        AND p.valid_from>=$3::timestamptz AND p.valid_from<$3::timestamptz+interval '24 hours'`,
      [owner, scope, other.day + "T00:00:00Z"],
    );
    assert(rows.some(({ data }) => data.key === other.key));
    checked += rows.length;
    const quote = fold(f.quote);
    if (
      rows.some(({ data }) =>
        fold([data.key, data.value, data.nextStep].filter(Boolean).join(" ")).includes(quote),
      )
    ) {
      collisions++;
      continue;
    }
    items.push(f);
    wrong.push(other.day);
    if (items.length === sample) break;
  }
  assert.equal(items.length, sample, "Not enough independently verified occupied dates");
  return { items, wrong, proof: { pairs: items.length, collisions, checked, consumed: used.size } };
}

async function draw(db: Store, model: string) {
  const originalIds = candidates(baseline, 1024);
  const excluded = new Set(originalIds);
  const ids = occupied ? candidates(suite, 2048).filter((i) => !excluded.has(i)) : originalIds;
  const { rows } = await db.query<{ data: Fact }>(
    `
 SELECT e.data FROM personal_events e JOIN memory_projection p
   ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.fact_key=e.fact_key AND p.revision=e.revision
 WHERE e.owner=$1 AND e.agent_id=$2 AND e.revision=ANY($3::int[])
   AND p.usable AND NOT p.stale AND p.status='active'
   AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
   AND p.vector_revision=e.revision AND p.vector_model=$4 AND e.valid_time @> statement_timestamp()
   AND NOT EXISTS(SELECT 1 FROM personal_events newer WHERE newer.owner=e.owner AND newer.agent_id=e.agent_id
     AND newer.fact_key=e.fact_key AND newer.revision>e.revision AND newer.valid_time @> statement_timestamp())
 `,
    [owner, scope, ids, model],
  );
  const found = new Map(rows.map(({ data: f }) => [f.revision, f]));
  const result: Row[] = [];
  for (const id of new Set(ids)) {
    const f = found.get(id);
    if (!f || f.layer !== "fact" || skip.has(f.key)) continue;
    const topic = f.key.split(":")[1];
    if (!topic || !/^[\p{Script=Han}]{2,16}$/u.test(topic)) continue;
    const quote = Array.from(f.value).slice(0, 18).join("");
    if (
      Array.from(quote).length < 12 ||
      /[「」“”"\r\n]|[A-Z]{2}-\d{1,4}/iu.test(quote) ||
      directTerms(quote).length
    )
      continue;
    result.push({ key: f.key, topic, quote, day: new Date(f.from).toISOString().slice(0, 10) });
    if (!occupied && result.length === sample) break;
  }
  if (occupied) return occupiedDays(db, result);
  assert.equal(result.length, sample);
  assert.equal(new Set(result.map((q) => q.key)).size, sample);
  // The counterfactual day must have no active record of any topic.
  const day = "2001-02-03";
  const negative = await db.query(
    `SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable
    AND valid_from>=$3::timestamptz AND valid_from<$3::timestamptz+interval '24 hours' LIMIT 1`,
    [owner, scope, day + "T00:00:00Z"],
  );
  assert.equal(negative.rows.length, 0);
  return { items: result, wrong: result.map(() => day), proof: undefined };
}

function prompt(f: Row, i: number, day: string) {
  const [y, m, d] = day.split("-");
  const chinese = y + "年" + Number(m) + "月" + Number(d) + "日";
  switch (i % 3) {
    case 0:
      return day + " 当天关于" + f.topic + "的记录中，原文有「" + f.quote + "」，能帮我查找吗？";
    case 1:
      return (
        "请查询" +
        chinese +
        "当天关于" +
        f.topic +
        "的记录，原文里有「" +
        f.quote +
        "」，能找到吗？"
      );
    default:
      return (
        "我记得原文有「" +
        f.quote +
        "」，关于" +
        f.topic +
        "的那条记录，生效日是" +
        day +
        "，有这条吗？"
      );
  }
}
const group = () => ({ n: 0, first: 0, hit8: 0, abstained: 0, clarification: 0, unrelated: 0 });
const groups = { iso: group(), chinese: group(), trailing: group(), wrongDate: group() };
const db = await createStore({ databaseUrl });
const vectorSql = trackVectorSql(db);
try {
  const model = await preparePg(db, url);
  const build = await provenance(db, owner, scope, model);
  assert(build.revision);
  const { items, wrong: alternatives, proof } = await draw(db, model);
  const digest = createHash("sha256");
  const ms: number[] = [];
  const review = process.argv.includes("--review-abstentions");
  const held: ReviewInput[] = [];
  for (const [i, f] of items.entries()) {
    for (const wrong of [false, true]) {
      const text = prompt(f, i, wrong ? alternatives[i] : f.day);
      assert(!text.includes(f.key) && directTerms(text).length === 0);
      digest.update(JSON.stringify([text, wrong ? null : f.key]) + "\n");
      const start = performance.now();
      const answer = await suggest(db, owner, { text }, url);
      ms.push(performance.now() - start);
      assert(answer.retrieval?.bounded && !answer.retrieval.actionsPaused && !answer.fact);
      assert(!answer.conflicts.length && !answer.affected.length);
      assert(answer.related.length <= 8);
      const g = wrong ? groups.wrongDate : [groups.iso, groups.chinese, groups.trailing][i % 3];
      g.n++;
      if (!wrong && answer.related[0] === f.key) g.first++;
      if (!wrong && answer.related.includes(f.key)) g.hit8++;
      if (!answer.related.length) {
        g.abstained++;
        if (review && !wrong) held.push({ ...f, text, offered: [...answer.uncertain] });
      }
      if (answer.retrieval.clarificationRequired || answer.uncertain.length) g.clarification++;
      if (
        wrong
          ? answer.related.length > 0 || answer.uncertain.length > 0
          : answer.related.length > 0 && !answer.related.includes(f.key)
      )
        g.unrelated++;
    }
  }
  ms.sort((a, b) => a - b);
  const finalSql = vectorSql();
  const diagnosis = review ? await reviewDateAbstentions(db, owner, scope, url, held) : undefined;
  console.log(
    JSON.stringify({
      suite,
      build,
      model,
      size,
      sample,
      proof,
      probes: digest.digest("hex"),
      groups,
      requests: ms.length,
      vectorSql: finalSql,
      ...(diagnosis ? { diagnosis, cumulativeSql: vectorSql() } : {}),
      p95Ms: ms[Math.ceil(ms.length * 0.95) - 1],
    }),
  );
} finally {
  await db.close();
}
