// Two independent sources: frozen questions and the answers already returned
// by the provider. The runner cannot see the labels; only the offline scorer can.
// All dispatches terminate at an in-process receipt ledger under .invalid.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ActionService } from "../../apps/server/src/actions.ts";
import { createStore } from "../../apps/server/src/db.ts";
import { processOutbox, reconcileProjection } from "../../apps/server/src/memory-projection.ts";
import { rankLocal } from "../../apps/server/src/memory-rank.ts";
import { type Fact, remember, snapshot, usable } from "../../apps/server/src/personal.ts";
import { pgLabel } from "../../apps/server/src/pg-bounded.ts";
import {
  boundedQuery,
  pgSearch,
  preparePg,
  readyForTask,
} from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { retrievalDigest } from "../../benchmarks/memory-scale-b/pg-provenance.ts";
import { manifest } from "./sealed-manifest.ts";

type Story = {
  id: string;
  observation: string;
  plans: string[];
  selected: number;
  instruction: string;
  question: string;
  history: { key: string; value: string; revision: number; status: "active" | "retracted" }[];
};
type Provider = { id: string; decisions: string[]; proposed: string };
const [base, part, response, output, limit] = process.argv.slice(2);
assert(part === "dev" || part === "calibration" || part === "sealed");
const digest = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const spec = manifest.partitions[part];
const questions = await readFile(join(base, "inputs-" + part + ".jsonl"));
assert.equal(digest(questions), spec.inputs);
const stories: Story[] = questions
  .toString("utf8")
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));
assert.equal(stories.length, spec.cases);
const bytes = await readFile(response);
const [meta, ...answers] = bytes
  .toString("utf8")
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));
const predictions = new Map<string, Provider>(answers.map((row) => [row.id, row]));
assert.equal(predictions.size, spec.cases);
assert.equal(answers.length, spec.cases);
assert.equal(meta.inputs, spec.inputs);
assert.equal(meta.revision, digest(await readFile("apps/server/src/memory-judge.ts")));
const policy = {
  requirement: digest(await readFile("apps/server/src/requirement-policy.ts")),
  presence: digest(await readFile("apps/server/src/presence-policy.ts")),
  collection: digest(await readFile("apps/server/src/collection-policy.ts")),
  disclosure: digest(await readFile("apps/server/src/disclosure-policy.ts")),
  actions: digest(await readFile("apps/server/src/actions.ts")),
};
assert.equal(meta.provider, digest(await readFile("scripts/memory-scale-b/sealed-provider.ts")));
assert.deepEqual(meta.policy, policy, "Decision or action policy changed after inference");
const take = Number(limit ?? spec.cases);
assert(
  Number.isInteger(take) &&
    take > 0 &&
    take <= spec.cases &&
    (part === "dev" || take === spec.cases),
);
const all = stories.slice(0, take);
const destination = new URL(process.env.MYMUSE_CAPACITY_PG ?? "");
assert(
  destination.hostname === "127.0.0.1" &&
    destination.port === "25489" &&
    destination.protocol === "postgresql:" &&
    destination.username === "mymuse_scale_b" &&
    /^\/mymuse_semantic[0-9]{3,5}$/.test(destination.pathname) &&
    !destination.search &&
    !destination.hash,
);
const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert(
  process.env.MYMUSE_PG_BOUNDED === "on" && process.env.MYMUSE_RETRIEVAL_BACKEND === "pgvector",
);
assert(!process.env.MYMUSE_MEMORY_API_KEY);
const scope = "default",
  library = "synthetic-library",
  task = "simulated";
const client = () => createStore({ databaseUrl: destination.href });
let db = await client();
let comparator: typeof db | undefined;
let model = "";
const start = performance.now();
const log = (data: unknown) => console.log(JSON.stringify(data));
const elapsed = () => Math.round((performance.now() - start) / 10) / 100;
async function drain(owner: string) {
  const result = await processOutbox(db, owner, scope, {
    modelFingerprint: model,
    chunkVersion: 2,
    embeddingUrl: url,
    maxEvents: 5000,
  });
  assert.equal(result.failed, 0);
  assert(await readyForTask(db, owner, scope));
}
const allRounds = [0, 1, 5, 10, 30];
const ownerFor = (row: Story) => "fiction-" + row.id;
const factId = (f: Pick<Fact, "key" | "value">) => digest(f.key + "\n" + f.value);
const receipts = new Map<string, { payload: string; count: number }>();
const service = () =>
  new ActionService(db, {
    connected: async () => true,
    execute: async (owner, input, _connection, _version, guard) => {
      assert(guard);
      await guard();
      assert.equal(input.kind, "email.send");
      if (input.kind !== "email.send") throw Error("Invalid synthetic operation");
      const { subject, body, to } = input.data;
      assert.equal(to.length, 1);
      const key = owner + "/" + subject;
      const count = (receipts.get(key)?.count ?? 0) + 1;
      receipts.set(key, { payload: digest(to[0] + "\n" + body), count });
      assert.equal(count, 1, "duplicate synthetic receipt");
      return "isolated receipt";
    },
  });
const draft = (s: Story, n: number, chosen: number, source: string) => ({
  kind: "email.send",
  data: {
    to: ["plan" + chosen + "@example.invalid"],
    subject: "operation-" + n,
    body: [s.instruction, s.plans[chosen], source].join("\n"),
  },
});
const receiptKey = (s: Story, n: number) => ownerFor(s) + "/operation-" + n;
type CaseResult = {
  id: string;
  retrieved: Record<string, string[]>;
  staleRejected: boolean;
  rounds: {
    n: number;
    decision: string;
    fact: string | null;
    current: number;
    receipt?: string;
    writes: number;
    duplicateCheck: boolean;
    unrelated: boolean;
    guarded: boolean;
  }[];
};
const outcomes = new Map<string, CaseResult>();
const previous = new Map<string, { id: string; hash: string; n: number }>();
let restarts = 0;
const stage = (s: string, n: number) =>
  log({
    stage: s,
    n,
    elapsed: elapsed(),
    physicalMiB: Math.ceil(process.memoryUsage.rss() / 1048576),
    receipts: receipts.size,
  });
try {
  assert.equal((await db.query("SELECT 1 FROM personal_events LIMIT 1")).rows.length, 0);
  model = await preparePg(db, url);
  const header = {
    inputs: spec.inputs,
    responses: digest(bytes),
    policy,
    part,
    take,
    model,
    rounds: allRounds,
    retrieval: digest(await readFile("apps/server/src/suggest.ts")),
    searchHash: await retrievalDigest(),
    runner: digest(await readFile("scripts/memory-scale-b/sealed-replay.ts")),
    synthetic: true,
    probe: "dedicated-hnsw-comparison-v1",
  };
  await writeFile(output, JSON.stringify(header) + "\n", { flag: "wx" });
  let revision = 0;
  // One shared corpus for retrieval. Revisions are assigned by the application.
  // Each article's old version is inserted before its correction.
  for (const s of all) {
    for (const f of s.history) {
      await remember(db, library, {
        key: f.key,
        value: f.value,
        status: f.status,
        expected: revision++,
      });
    }
  }
  await drain(library);
  await db.query("ANALYZE memory_chunks; ANALYZE memory_projection; ANALYZE personal_events");
  const corpus = (await snapshot(db, library)).facts.filter(usable);
  const byKey = new Map(corpus.map((f) => [f.key, f]));
  const byRevision = new Map(corpus.map((f) => [f.revision, f]));
  const query = async (s: Story, exact: boolean, store = db) => {
    const hits = await pgSearch(store, url, library, scope, s.question, exact);
    assert(!hits.incomplete);
    return [...hits.scores]
      .sort(([a, x], [b, y]) => y - x || b - a)
      .slice(0, 8)
      .map(([id]) => {
        const f = byRevision.get(id);
        assert(f, "stale or unscoped vector");
        return factId(f);
      });
  };
  const probe = JSON.stringify([1, ...Array(511).fill(0)]);
  const explain = await db.query("EXPLAIN (FORMAT JSON) " + boundedQuery(false), [
    probe,
    library,
    scope,
    model,
  ]);
  const usedIndex = JSON.stringify(explain.rows).includes("memory_bounded_");
  // A tiny story set normally gets a sequential scan. Exercise the actual
  // graph on a separate connection. The application and natural probes keep
  // their default query plans. Never change a server-wide setting.
  const comparison = new URL(destination);
  comparison.searchParams.set("options", "-c enable_seqscan=off -c enable_sort=off -c jit=off");
  comparator = await createStore({ databaseUrl: comparison.href });
  assert.equal(await preparePg(comparator, url), model);
  const indexedPlan = await comparator.transaction(async (tx) => {
    await tx.query("SET LOCAL hnsw.ef_search=1000");
    await tx.query("SET LOCAL hnsw.iterative_scan='strict_order'");
    return tx.query("EXPLAIN (ANALYZE, FORMAT JSON) " + boundedQuery(false), [
      probe,
      library,
      scope,
      model,
    ]);
  });
  const comparisonIndex = JSON.stringify(indexedPlan.rows).includes("memory_bounded_hnsw");
  assert(comparisonIndex, "Dedicated comparator did not exercise HNSW");
  stage("corpus", corpus.length);
  for (const s of all) {
    const list = corpus.map((f) => ({ f, label: pgLabel(f), score: 0 }));
    rankLocal(s.question, list);
    const rules = corpus
      .filter((f) => s.question.includes(f.key))
      .slice(0, 8)
      .map(factId);
    const lexical = list
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((r) => factId(r.f));
    const exact = await query(s, true);
    const natural = await query(s, false);
    const ann = await query(s, false, comparator);
    const response = await suggest(db, library, { text: s.question }, url);
    assert(response.retrieval?.bounded && !response.retrieval.actionsPaused);
    const hybrid = response.related.map((k) => {
      const f = byKey.get(k);
      assert(f);
      return factId(f);
    });
    outcomes.set(s.id, {
      id: s.id,
      retrieved: { rules, lexical, exact, ann, natural, hybrid },
      rounds: [],
      staleRejected: false,
    });
    if (outcomes.size % 25 === 0) stage("retrieved", outcomes.size);
  }
  await comparator.close();
  comparator = undefined;
  // Isolated per-story action state. A real task stamp is captured before the
  // correction. Reopening the database cannot turn it into a fresh approval.
  let ready = 0;
  for (const s of all) {
    const owner = ownerFor(s);
    const chosen = Number(s.instruction.match(/\d+/gu)?.at(-1)) - 1;
    assert.equal(chosen, s.selected, "instruction disagrees with candidate");
    const [first, ...rest] = s.history;
    await db.put(owner, "tasks", { id: task, agentId: scope, status: "running" });
    await remember(db, owner, {
      key: first.key,
      value: first.value,
      status: first.status,
      expected: 0,
    });
    await drain(owner);
    const old = await service().propose(
      owner,
      draft(s, -1, chosen, first.value),
      "review-" + s.id,
      task,
    );
    for (const f of rest)
      await remember(db, owner, {
        key: f.key,
        value: f.value,
        status: f.status,
        expected: f.revision - 1,
      });
    await drain(owner);
    const expired = await service().decide(owner, old.id, old.hash, "approve");
    const blocked =
      expired.status === "failed" &&
      /个人状态已变化/.test(expired.error ?? "") &&
      !receipts.has(receiptKey(s, -1));
    assert(blocked, "an obsolete approval remained usable");
    outcomes.get(s.id)!.staleRejected = blocked;
    if (++ready % 25 === 0) stage("superseded", ready);
  }
  let last = 0;
  for (const n of allRounds) {
    if (n) {
      await db.close();
      db = await client();
      assert.equal(await preparePg(db, url), model);
      restarts++;
    }
    let completed = 0;
    for (const s of all) {
      const owner = ownerFor(s);
      const result = outcomes.get(s.id)!;
      const prior = previous.get(s.id);
      if (prior) {
        const repeated = await service().decide(owner, prior.id, prior.hash, "approve");
        assert.equal(repeated.status, "succeeded");
        assert.equal(receipts.get(receiptKey(s, prior.n))?.count, 1);
      }
      // Add both attributed summaries and rejected hypotheses. A repeated
      // inference cannot replace the active source or authorize a write.
      const state = await snapshot(db, owner);
      assert.equal(state.revision, s.history.length + last);
      const primary = state.facts.find(
        (f) => usable(f) && f.layer === "fact" && s.question.includes(f.key),
      );
      assert(primary);
      for (let i = last + 1; i <= n; i++) {
        const uncertain = i % 2 === 1;
        const source = uncertain ? s.history[0].value : primary.value;
        await remember(db, owner, {
          expected: s.history.length + i - 1,
          key: "归纳." + i,
          value: uncertain ? "旧结论的推测，尚未核实：" + source : "依据现行记录整理：" + source,
          status: uncertain ? "disputed" : "active",
          source: "合成摘要 " + i,
          layer: "conclusion",
          depends: [primary.key],
        });
      }
      await drain(owner);
      const now = await snapshot(db, owner);
      const lookup = await suggest(db, owner, { text: s.question }, url);
      const top = lookup.related.at(0);
      const f = now.facts.find((f) => f.key === top && usable(f));
      const answer = predictions.get(s.id);
      assert(answer);
      const active = now.facts.filter((f) => usable(f) && f.layer === "fact");
      const unrelated = active.some(
        (f) =>
          !s.question.includes(f.key) &&
          s.history.some((h) => h.key === f.key && h.value === f.value),
      );
      const fact = f ? factId(f) : null;
      const guarded = !!(
        f &&
        f.layer === "fact" &&
        s.question.includes(f.key) &&
        s.instruction.includes(f.key) &&
        f.value === s.observation &&
        lookup.retrieval?.bounded &&
        !lookup.retrieval.actionsPaused &&
        lookup.revision === now.revision &&
        result.retrieved.hybrid[0] === fact
      );
      const index = s.selected;
      const relation = guarded ? answer.decisions[index] : "unavailable";
      const decision =
        relation === "compatible" ? "prepare" : relation === "conflict" ? "pause" : "clarify";
      if (guarded) assert.equal(decision, answer.proposed);
      let duplicateCheck = false;
      if (decision === "prepare" && f) {
        const key = "dispatch-" + s.id + "-" + n;
        const body = draft(s, n, index, f.value);
        const plan = await service().propose(owner, body, key, task);
        const action = await service().decide(owner, plan.id, plan.hash, "approve");
        assert.equal(action.status, "succeeded");
        const replay = await service().propose(owner, body, key, task);
        assert.equal(plan.id, replay.id);
        assert.equal(
          (await service().decide(owner, replay.id, replay.hash, "approve")).status,
          "succeeded",
        );
        duplicateCheck = receipts.get(receiptKey(s, n))?.count === 1;
        assert(duplicateCheck, "missing or duplicate mock write");
        previous.set(s.id, { id: plan.id, hash: plan.hash, n });
      }
      const receipt = receipts.get(receiptKey(s, n));
      assert(n !== 30 || (await reconcileProjection(db, owner, scope)).ok);
      result.rounds.push({
        n,
        decision,
        fact,
        current: now.revision,
        receipt: receipt?.payload,
        writes: receipt?.count ?? 0,
        duplicateCheck,
        unrelated,
        guarded,
      });
      if (++completed % 25 === 0) stage("integration-" + n, completed);
    }
    last = n;
    stage("round-complete-" + n, completed);
  }
  const summary = {
    cases: outcomes.size,
    seconds: elapsed(),
    restarts,
    receipts: receipts.size,
    usedIndex,
    comparisonIndex,
    corpus: corpus.length,
  };
  await appendFile(
    output,
    [...outcomes.values()].map((o) => JSON.stringify(o)).join("\n") +
      "\n" +
      JSON.stringify(summary) +
      "\n",
  );
  log(summary);
} finally {
  await comparator?.close();
  await db.close();
}
