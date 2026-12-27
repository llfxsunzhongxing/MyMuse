// Strictly query-only evaluation of the ordinary user path. Labels are read
// only after the final prediction has been emitted. There is no query expansion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { createStore } from "../../apps/server/src/db.ts";
import { boundedMode } from "../../apps/server/src/pg-bounded.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { provenance } from "./pg-provenance.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const [base, part] = process.argv.slice(2);
assert(part === "development" || part === "holdout" || part === "dated");
const split = {
  dated: {
    n: 256,
    questions: "e1b37830980e5e2fc034d6e1ebdac7b59b0ed25acca3ab17fdbd9e202a7248d4",
    labels: "d8128b268cd8f7d548b7c07a89bb24997c37635bd854934a4d3e230e7e182730",
  },
  development: {
    n: 128,
    questions: "1f8ccaf93c3e44ec05376eea7c54417399cb65638ee7f3477163981a21f1934c",
    labels: "0d2f7624cb001ed0c9ea18cfbf62c7b0dac23a69da9e5d673b8d38db1fbf7bea",
  },
  holdout: {
    n: 256,
    questions: "c3ed746fad2f0e0ddae49eaaec7b9beab60175f480c7f64878a7c7039d0ef373",
    labels: "82816b91ad9cd76aa1ac8a001dde889df63351b1a2fed04f6bc83b7c901b8680",
  },
}[part];
const url = process.env.MYMUSE_BENCH_URL!;
assert(
  new URL(databaseUrl).pathname === "/mymuse_capacity1m" && new URL(url).hostname === "127.0.0.1",
);
assert(!process.env.MYMUSE_MEMORY_API_KEY);
const blob = await readFile(
  join(base, (part === "dated" ? "repaired-" : "final-") + part, "questions.jsonl"),
);
assert.equal(digest(blob), split.questions);
const items = blob
  .toString("utf8")
  .trim()
  .split("\n")
  .map((s) => JSON.parse(s) as { id: number; question: string | null });
assert.equal(items.length, split.n);
const db = await createStore({ databaseUrl });
const owner = "local-user",
  agent = "default";
const log = (result: unknown) => console.log(JSON.stringify(result));
const checkKeys = new Set<string>();
// Serial requests. The historical baseline did not emit these stage events.
// The two parallel phases may overlap, so their sum isn't end-to-end time.
const timing = channel("mymuse.memory.lookup");
const phases: Array<{ phase: string; outcome: string; ms: number }> = [];
const observe = (v: unknown) => {
  const { phase, outcome, elapsedMs } = v as { phase: string; outcome: string; elapsedMs: number };
  assert(["visibility", "direct", "vector", "retired", "candidates"].includes(phase));
  assert(["ok", "cancelled", "failed"].includes(outcome) && Number.isFinite(elapsedMs));
  phases.push({ phase, outcome, ms: Number(elapsedMs.toFixed(3)) });
};
timing.subscribe(observe);
try {
  const model = await preparePg(db, url);
  assert.equal(boundedMode(), "on");
  const {
    rows: [count],
  } = await db.query<{ n: number }>(
    `
   SELECT count(*)::int n FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable
   AND vector_model=$3 AND revision=vector_revision`,
    [owner, agent, model],
  );
  assert.equal(count.n, 1_000_000);
  log({
    stage: "start",
    part,
    model,
    facts: count.n,
    ...split,
    build: await provenance(db, owner, agent, model),
    runner: digest(await readFile(new URL(import.meta.url))),
  });
  let position = 0;
  const ledger = trackVectorSql(db, () => ({ index: position }));
  const freeMiB = () => Math.round(freemem() / (1024 * 1024));
  for (const [index, { id, question }] of items.entries()) {
    position = index;
    assert.equal(id, index);
    if (!question) {
      log({ stage: "invalid-question", id });
      continue;
    }
    phases.length = 0;
    const tick = performance.now();
    const reply = await suggest(db, owner, { text: question }, url).catch((error: unknown) => {
      log({
        stage: "failed",
        id,
        freeMiB: freeMiB(),
        elapsed: performance.now() - tick,
        phases,
        vectorSql: ledger(true),
      });
      throw error;
    });
    if (!reply?.retrieval?.bounded || reply.retrieval.actionsPaused) {
      log({
        stage: "incomplete",
        id,
        freeMiB: freeMiB(),
        elapsed: performance.now() - tick,
        stale: !reply,
        bounded: Boolean(reply?.retrieval?.bounded),
        phases,
        degraded: Boolean(reply?.retrieval?.degraded),
        vectorSql: ledger(true),
      });
      throw Error("Incomplete live read");
    }
    const elapsed = performance.now() - tick;
    assert(reply.related.length <= 8 && reply.expansion === "off" && !reply.judged);
    for (const k of [...reply.related, ...reply.uncertain]) checkKeys.add(k);
    log({
      stage: "prediction",
      id,
      elapsed,
      freeMiB: freeMiB(),
      phases,
      keys: reply.related,
      uncertain: reply.uncertain,
      clarify: Boolean(reply.retrieval.clarificationRequired || reply.uncertain.length),
    });
  }
  const labels = await readFile(join(base, "labels-" + part + ".jsonl"));
  assert.equal(digest(labels), split.labels);
  const targets = labels
    .toString("utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s) as { key: string; revision: number; valueHash: string });
  assert.equal(targets.length, split.n);
  for (const t of targets) checkKeys.add(t.key);
  const keys = [...checkKeys];
  const verified = new Map<string, { revision: number; valueHash: string }>();
  for (let i = 0; i < keys.length; i += 256) {
    const { rows } = await db.query<{ key: string; value: string; revision: number }>(
      `
     SELECT p.fact_key AS key,e.data->>'value' AS value,e.revision
       FROM memory_projection p JOIN personal_events e ON
       p.owner=e.owner AND p.agent_id=e.agent_id AND p.fact_key=e.fact_key AND p.revision=e.revision
     WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=ANY($3::text[])
       AND p.usable AND NOT p.stale AND p.status='active' AND e.valid_time @> statement_timestamp()
       AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
       AND p.vector_model=$4 AND p.vector_revision=e.revision AND NOT EXISTS (
         SELECT 1 FROM personal_events x WHERE x.owner=p.owner AND x.agent_id=p.agent_id
         AND x.fact_key=p.fact_key AND x.revision>p.revision AND x.valid_time @> statement_timestamp())`,
      [owner, agent, keys.slice(i, i + 256), model],
    );
    for (const r of rows) verified.set(r.key, { revision: r.revision, valueHash: digest(r.value) });
  }
  assert.equal(verified.size, keys.length, "Candidate outside visibility");
  for (const row of targets)
    assert.deepEqual(
      verified.get(row.key),
      { revision: row.revision, valueHash: row.valueHash },
      "Wrong target revision or value",
    );
  log({
    stage: "end",
    part,
    verified: verified.size,
    targets: targets.length,
    vectorSql: ledger(),
  });
} finally {
  timing.unsubscribe(observe);
  await db.close();
}
