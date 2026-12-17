import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { judgeConfigured, judgeMemory } from "../apps/server/src/memory-judge.ts";

const labels = { x: "conflict", u: "uncertain", o: "compatible" } as const;
const seen = new Set<string>();
function readSuite(name: string, expectedHash: string, batches: number, size: number) {
  const raw = readFileSync(new URL(`./memory-${name}.txt`, import.meta.url), "utf8")
    .replaceAll("\r\n", "\n")
    .trim();
  const digest = createHash("sha256").update(raw).digest("hex");
  if (digest !== expectedHash) throw Error("Dataset changed; version the split before evaluation");
  const groups = raw.split("\n---\n").map((batch) =>
    batch.split("\n").map((line) => {
      const [topic, text, ...cards] = line.split("|");
      if (
        !topic ||
        !text ||
        seen.has(text) ||
        cards.length !== 3 ||
        new Set(cards.map((c) => c.slice(1))).size !== 3
      )
        throw Error("Invalid scenario");
      seen.add(text);
      return {
        topic,
        text,
        cards: cards.map((c, i) => {
          const expected = labels[c[0] as keyof typeof labels];
          const [value, nextStep, ...rest] = c.slice(1).split(">");
          if (!expected || !value || nextStep === "" || rest.length) throw Error("Invalid plan");
          return { expected, input: { key: `事项${i + 1}`, value, nextStep } };
        }),
      };
    }),
  );
  if (groups.length !== batches || groups.some((g) => g.length !== size))
    throw Error("Invalid split");
  return groups.map((cases) => ({ cases, digest }));
}
const [probe, validation, final] = readSuite(
  "generalization",
  "87c6b970815e7780bd4a86146fe15dea0127408f87441158ce918a96e44a9152",
  3,
  16,
);
const [changes] = readSuite(
  "changes",
  "20fab7cc6e63421930f74fb845fb69fdaef5e2ce11ddaca7f14edec41188d678",
  1,
  8,
);
const [transfer] = readSuite(
  "transfer",
  "10550fd15cfd189c717f88fe70c1311ea8802d87040b98fbd1b469f9e59045d7",
  1,
  10,
);
const suites = { probe, validation, final, changes, transfer };
const split = process.argv.at(-1) ?? "";
if (split === "check") {
  console.log(seen.size, "unique observations,", seen.size * 3, "candidates");
  process.exit(0);
}
if (!Object.hasOwn(suites, split) || !judgeConfigured())
  throw Error("Set memory API credentials and choose " + Object.keys(suites).join(", "));
const { cases, digest } = suites[split as keyof typeof suites];
type Label = (typeof labels)[keyof typeof labels];
const outcomes: { topic: string; index: number; expected: Label; actual: Label | "unavailable" }[] =
  [];
for (const { topic, text, cards } of cases) {
  const result = await judgeMemory(
    text,
    cards.map((c) => c.input),
  );
  for (const [i, { expected, input }] of cards.entries()) {
    const actual = !result
      ? "unavailable"
      : result.evidence.some((e) => e.key === input.key)
        ? "conflict"
        : result.uncertain.includes(input.key)
          ? "uncertain"
          : "compatible";
    outcomes.push({ topic, index: i + 1, expected, actual });
  }
}
const classes = Object.values(labels).map((label) => {
  const row = outcomes.filter((o) => o.expected === label);
  const predicted = outcomes.filter((o) => o.actual === label).length;
  const hits = row.filter((o) => o.actual === label).length;
  return {
    label,
    total: row.length,
    hits,
    precision: predicted ? hits / predicted : null,
    recall: hits / row.length,
  };
});
const correct = outcomes.filter((o) => o.expected === o.actual).length;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
console.log(
  JSON.stringify(
    {
      split,
      synthetic: true,
      model: process.env.MYMUSE_MEMORY_MODEL,
      dataset: digest,
      judge: hash(
        readFileSync(
          new URL("../apps/server/src/memory-judge.ts", import.meta.url),
          "utf8",
        ).replaceAll("\r\n", "\n"),
      ),
      planned: outcomes.length,
      correct,
      unavailable: outcomes.filter((o) => o.actual === "unavailable").length,
      classes,
      errors: outcomes.filter((o) => o.expected !== o.actual),
    },
    null,
    2,
  ),
);
if (correct !== outcomes.length) process.exitCode = 1;
