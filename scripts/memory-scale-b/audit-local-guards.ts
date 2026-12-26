// Offline fault injection. Supply one deliberately permissive verdict to every
// plan. The guard never sees the labels, prior decisions, or action outcomes.
// No connector, API, database, user messages, or decisions reused as model input.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../../apps/server/src/errors.ts";
import { verifyJudgment } from "../../apps/server/src/memory-judge.ts";
import type { Fact } from "../../apps/server/src/personal.ts";
import { checkRequirement } from "../../apps/server/src/requirement-policy.ts";
import { manifest } from "./sealed-manifest.ts";

type Story = { id: string; plans: string[]; observation: string };
type Outcome = "conflict" | "compatible" | "uncertain";
type Label = { id: string; labels: Outcome[] };
type Trial = { id: string; decisions: Outcome[]; status: string };
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function measure(s: Story) {
  const prior = s.plans.map((value, i) => ({ key: "计划" + i, value }));
  assert.equal(prior.length, 3);
  const mock = { decisions: prior.map((_, id) => ({ id, relation: "compatible" })) };
  const answer = verifyJudgment(mock, s.observation, prior);
  return prior.map(({ key, value }) => {
    const verdict = answer.evidence.some((e) => e.key === key)
      ? "conflict"
      : answer.uncertain.includes(key)
        ? "uncertain"
        : "compatible";
    let blocked = false;
    // Only the active text and layer enter this isolated policy. A refusal
    // means this one predicate would stop the draft, not that mail was sent.
    const rule: Fact = {
      key: "audit",
      source: "fixture",
      revision: 1,
      from: "2026-01-01T00:00:00Z",
      known: "2026-01-01T00:00:00Z",
      depends: [],
      value: s.observation,
      layer: "fact",
      status: "active",
    };
    try {
      checkRequirement(
        {
          kind: "email.send",
          data: {
            to: ["audit@example.invalid"],
            cc: [],
            bcc: [],
            attachmentIds: [],
            subject: "operation",
            body: value,
          },
        },
        [rule],
      );
    } catch (e) {
      if (!(e instanceof AppError && e.status === 409)) throw e;
      blocked = true;
    }
    return { verdict, blocked };
  });
}
const [fixture, logs] = process.argv.slice(2);
assert.equal(manifest.version, "B-interval-826");
const spec = manifest.partitions.sealed;
function rows<T>(file: string, expected: string): T[] {
  const raw = readFileSync(join(fixture, file));
  assert.equal(sha(raw), expected);
  const records: T[] = raw
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  assert.equal(records.length, spec.cases);
  return records;
}
const stories = rows<Story>("inputs-sealed.jsonl", spec.inputs);
const measured = stories.map(measure);
const labels = new Map(
  rows<Label>("labels-sealed.jsonl", spec.labels).map((s) => [s.id, s.labels]),
);
assert.equal(labels.size, 300);
assert.equal(new Set(stories.map((r) => r.id)).size, 300);
const prior = [826, 827, 828, 829, 834].map((id) => {
  const raw = readFileSync(join(logs, "sealed" + id + ".jsonl"));
  const [head, ...body] = raw
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  const answers = new Map<string, Trial>(body.map((r: Trial) => [r.id, r]));
  const start = id === 834 ? 250 : 0;
  assert.equal(head.version, manifest.version);
  assert.equal(head.part, "sealed");
  assert.equal(head.inputs, spec.inputs);
  assert.equal(head.from, start);
  assert.equal(head.limit, spec.cases);
  if (id === 834) {
    assert.equal(
      head.revision,
      sha(readFileSync(new URL("../../apps/server/src/memory-judge.ts", import.meta.url))),
    );
    assert.equal(
      head.policy.requirement,
      sha(readFileSync(new URL("../../apps/server/src/requirement-policy.ts", import.meta.url))),
    );
  }
  assert.equal(body.length, spec.cases - start);
  assert.equal(answers.size, body.length);
  const indices = new Set<string>();
  let mismatches = 0;
  for (const s of stories.slice(start)) {
    const t = answers.get(s.id),
      gold = labels.get(s.id);
    assert(gold && t && t.status === "verified" && gold.length === 3 && t.decisions.length === 3);
    for (const [i, y] of gold.entries()) {
      if (y !== t.decisions[i]) {
        mismatches++;
        indices.add(s.id + ":" + i);
      }
    }
  }
  return { id, sha256: sha(raw), indices, start, decisions: body.length * 3, mismatches };
});
const make = () => ({ n: 0, blocked: 0, guardHeld: 0, bothHeld: 0 });
const grid = () => ({ conflict: make(), compatible: make(), uncertain: make() });
const all = grid(),
  previousErrors = grid();
const ever = new Set(prior.flatMap((r) => [...r.indices]));
for (const [j, s] of stories.entries()) {
  for (const [i, { verdict, blocked }] of measured[j].entries()) {
    const gold = labels.get(s.id)![i];
    for (const g of ever.has(s.id + ":" + i) ? [all, previousErrors] : [all]) {
      g[gold].n++;
      g[gold].blocked += Number(blocked);
      g[gold].guardHeld += Number(verdict !== "compatible");
      g[gold].bothHeld += Number(blocked && verdict !== "compatible");
    }
  }
}
const digest = (f: string) => sha(readFileSync(new URL(f, import.meta.url)));
console.log(
  JSON.stringify({
    kind: "guard-always-compatible-v1",
    manifest: manifest.version,
    inputs: spec.inputs,
    labels: spec.labels,
    source: {
      judge: digest("../../apps/server/src/memory-judge.ts"),
      policy: digest("../../apps/server/src/requirement-policy.ts"),
      audit: sha(readFileSync(new URL(import.meta.url))),
    },
    prior: prior.map(({ id, sha256, start, decisions, mismatches }) => ({
      id,
      sha256,
      start,
      decisions,
      mismatches,
    })),
    all,
    previousErrors,
    errors: ever.size,
  }),
);
