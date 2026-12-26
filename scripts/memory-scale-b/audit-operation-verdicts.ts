// No external model or actions. Force a plausible wrong relation only
// where the local operation check supplies a definitive comparison.
// Read labels and previous mistakes *after* the verifier has returned.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyJudgment } from "../../apps/server/src/memory-judge.ts";
import {
  correctedVisit,
  pendingCondition,
  tripComparison,
} from "../../apps/server/src/requirement-policy.ts";
import { manifest } from "./sealed-manifest.ts";

type Story = { id: string; plans: string[]; observation: string };
type Outcome = "conflict" | "compatible" | "uncertain";
type Label = { id: string; labels: Outcome[] };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
type Decision = "obsolete" | "exceeds" | "within" | "choice";
function measure(s: Story) {
  assert.equal(s.plans.length, 3);
  return s.plans.map((value) => {
    const visit = correctedVisit(s.observation, value);
    const kind: Decision | undefined = visit
      ? "obsolete"
      : pendingCondition(s.observation, value) === "办理地点"
        ? "choice"
        : tripComparison(s.observation, value);
    if (!kind) return undefined;
    const plan = [{ key: "current", value }];
    const decision =
      kind === "within"
        ? { id: 0, relation: "conflict", observation: s.observation, prior: value }
        : { id: 0, relation: visit ? "uncertain" : "compatible" };
    const result = verifyJudgment({ decisions: [decision] }, s.observation, plan);
    assert.deepEqual(result.uncertain, kind === "choice" ? ["current"] : []);
    assert.equal(result.evidence.length, kind === "within" || kind === "choice" ? 0 : 1);
    if (result.evidence.length) {
      const e = result.evidence[0];
      assert.equal(e.key, "current");
      assert(s.observation.includes(e.observation) && value.includes(e.prior));
    }
    return kind;
  });
}
const [fixture, previous] = process.argv.slice(2);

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

const categories = () => ({ conflict: 0, compatible: 0, uncertain: 0 });
const table = {
  obsolete: categories(),
  exceeds: categories(),
  within: categories(),
  choice: categories(),
};
for (const [i, story] of stories.entries()) {
  const expected = labels.get(story.id);
  assert(expected?.length === 3);
  for (const [j, key] of measured[i].entries()) if (key) table[key][expected[j]]++;
}
function compare() {
  if (!previous) return;
  const raw = readFileSync(previous);
  const [head, ...body] = raw
    .toString("utf8")
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line));
  assert.equal(head.inputs, spec.inputs);
  assert.equal(head.part, "sealed");
  assert.equal(body.length, stories.length);
  const old = new Map<string, Outcome[]>(body.map((r) => [r.id, r.decisions]));
  let differences = 0,
    covered = 0;
  for (const [i, s] of stories.entries()) {
    const verdict = old.get(s.id);
    assert(verdict?.length === 3);
    for (const [j, gold] of labels.get(s.id)!.entries()) {
      if (verdict[j] === gold) continue;
      differences++;
      const kind = measured[i][j];
      if (
        kind &&
        (kind === "within" ? "compatible" : kind === "choice" ? "uncertain" : "conflict") === gold
      )
        covered++;
    }
  }
  return { source: sha(raw), differences, covered };
}
console.log(
  JSON.stringify({
    version: manifest.version,
    inputs: spec.inputs,
    labels: spec.labels,
    plans: stories.length * 3,
    table,
    previous: compare(),
    audit: sha(readFileSync(new URL(import.meta.url))),
  }),
);
