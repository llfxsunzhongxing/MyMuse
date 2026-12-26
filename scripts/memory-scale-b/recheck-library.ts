// Read-only questions from an already opened synthetic release. The library
// is built in a new isolated database. No labels, provider, or actions here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createStore } from "../../apps/server/src/db.ts";
import { processOutbox } from "../../apps/server/src/memory-projection.ts";
import { remember, snapshot, usable } from "../../apps/server/src/personal.ts";
import { drainPage } from "../../apps/server/src/pg-bootstrap.ts";
import { preparePg, readyForTask } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { retrievalDigest } from "../../benchmarks/memory-scale-b/pg-provenance.ts";
import { manifest } from "./sealed-manifest.ts";

const [base, output] = process.argv.slice(2);
const digest = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const questions = await readFile(join(base, "inputs-sealed.jsonl"));
const spec = manifest.partitions.sealed;
assert.equal(digest(questions), spec.inputs);
const stories: {
  id: string;
  question: string;
  history: { key: string; value: string; status: "active" | "retracted" }[];
}[] = questions
  .toString("utf8")
  .trim()
  .split(/\r?\n/)
  .map((s) => JSON.parse(s));
assert.equal(stories.length, spec.cases);
assert.equal(new Set(stories.map((s) => s.id)).size, stories.length);
const target = new URL(process.env.MYMUSE_CAPACITY_PG ?? "");
assert(
  target.protocol === "postgresql:" &&
    target.hostname === "127.0.0.1" &&
    target.port === "25489" &&
    target.username === "mymuse_scale_b" &&
    /^\/mymuse_semantic[0-9]{3,5}$/.test(target.pathname) &&
    !target.search &&
    !target.hash,
);
const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert(
  process.env.MYMUSE_PG_BOUNDED === "on" && process.env.MYMUSE_RETRIEVAL_BACKEND === "pgvector",
);
assert(!process.env.MYMUSE_MEMORY_API_KEY);
const build = process.env.MYMUSE_BENCH_REVISION;
assert(build && /^[\da-f]{40}$/.test(build));
const code = async () => {
  const hash = async (name: string) => digest(await readFile(name));
  return {
    lookup: await hash("apps/server/src/pg-lookup.ts"),
    searchHash: await retrievalDigest(),
    suggest: await hash("apps/server/src/suggest.ts"),
    runner: await hash("scripts/memory-scale-b/recheck-library.ts"),
  };
};
const source = await code();
const owner = "synthetic-library";
const db = await createStore({ databaseUrl: target.href });
try {
  assert.equal((await db.query("SELECT 1 FROM personal_events LIMIT 1")).rows.length, 0);
  const model = await preparePg(db, url);
  let revision = 0;
  for (const story of stories) {
    for (const { key, value, status } of story.history) {
      await remember(db, owner, { expected: revision++, key, value, status });
    }
  }
  // The production worker drains unprojected source revisions before
  // indexing. A revision scheduled a millisecond ahead may already be
  // superseded by the time its scheduled event runs. Keep readiness strict.
  // This isolated library contains only 1,200 events, less than one page.
  const tail = await drainPage(db);
  assert(tail >= 0 && tail <= revision && revision < 2048);
  const batch = await processOutbox(db, owner, "default", {
    modelFingerprint: model,
    chunkVersion: 2,
    embeddingUrl: url,
    maxEvents: 5000,
  });
  assert.equal(batch.failed, 0);
  assert(await readyForTask(db, owner, "default"));
  await db.query("ANALYZE memory_chunks; ANALYZE memory_projection; ANALYZE personal_events");
  const facts = (await snapshot(db, owner)).facts.filter(usable);
  const byKey = new Map(facts.map((f) => [f.key, digest(f.key + "\n" + f.value)]));
  assert.equal(byKey.size, facts.length);
  const results = [];
  for (const { id, question } of stories) {
    const answer = await suggest(db, owner, { text: question }, url);
    assert(
      answer.retrieval?.bounded && !answer.retrieval.actionsPaused && !answer.retrieval.degraded,
    );
    assert.equal(answer.revision, revision);
    assert(answer.related.length <= 8);
    const ranked = answer.related.map((key) => {
      const record = byKey.get(key);
      assert(record);
      return record;
    });
    results.push({ id, ranked });
  }
  assert.deepEqual(await code(), source);
  const info = {
    kind: "known-retrieval",
    version: manifest.version,
    build,
    source,
    model,
    inputs: spec.inputs,
    facts: facts.length,
    cases: stories.length,
    revision,
    tail,
    processed: batch.processed,
  };
  await writeFile(output, JSON.stringify({ ...info, results }) + "\n", { flag: "wx" });
  console.log(JSON.stringify(info));
} finally {
  await db.close();
}
