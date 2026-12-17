import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { judgeConfigured, judgeMemory } from "../apps/server/src/memory-judge.ts";

const labels = ["conflict", "compatible", "uncertain"] as const;
const extended = process.argv.includes("--extended");
if (extended && process.env.DEEPSEEK_API_KEY) {
  process.env.MYMUSE_MEMORY_MODEL = "deepseek-chat";
  process.env.MYMUSE_MEMORY_API_KEY = process.env.DEEPSEEK_API_KEY;
}
const scopeRun = process.argv.includes("--scope");
const source = readFileSync(
  new URL(
    extended
      ? "./memory-extended.json"
      : scopeRun
        ? "./memory-scope.json"
        : "./memory-holdout.json",
    import.meta.url,
  ),
  "utf8",
)
  .replace(/^\uFEFF/, "")
  .replaceAll("\r\n", "\n")
  .trim();
const cases = z
  .array(
    z.object({
      id: z.int(),
      text: z.string().min(2),
      value: z.string().min(2),
      expected: z.enum(labels),
    }),
  )
  .length(extended ? 36 : scopeRun ? 12 : 24)
  .parse(JSON.parse(source));
if (
  new Set(cases.map((c) => c.id)).size !== cases.length ||
  new Set(cases.map((c) => JSON.stringify([c.text, c.value]))).size !== cases.length ||
  labels.some(
    (l) => cases.filter((c) => c.expected === l).length !== (extended ? 12 : scopeRun ? 4 : 8),
  )
)
  throw Error("Invalid holdout");
if (!judgeConfigured()) throw Error("Configure MYMUSE_MEMORY_MODEL and MYMUSE_MEMORY_API_KEY");
const outcomes: { id: number; expected: string; actual: string }[] = [];
for (const { id, text, value, expected } of cases) {
  const result = await judgeMemory(text, [{ key: "计划", value }]);
  const actual = !result
    ? "unavailable"
    : result.evidence.length
      ? "conflict"
      : result.uncertain.length
        ? "uncertain"
        : "compatible";
  outcomes.push({ id, expected, actual });
}
const classes = labels.map((label) => {
  const row = outcomes.filter((c) => c.expected === label);
  const predicted = outcomes.filter((c) => c.actual === label).length;
  const hits = row.filter((c) => c.actual === label).length;
  return {
    label,
    precision: predicted ? hits / predicted : null,
    recall: hits / row.length,
    counts: Object.fromEntries(
      [...labels, "unavailable"].map((a) => [a, row.filter((c) => c.actual === a).length]),
    ),
  };
});
const correct = outcomes.filter((c) => c.expected === c.actual).length;
console.log(
  JSON.stringify(
    {
      model: process.env.MYMUSE_MEMORY_MODEL,
      synthetic: true,
      suite: extended ? "extended" : scopeRun ? "scope" : "holdout",
      sha256: createHash("sha256").update(source).digest("hex"),
      planned: cases.length,
      answered: outcomes.filter((c) => c.actual !== "unavailable").length,
      correct,
      classes,
      outcomes,
    },
    null,
    2,
  ),
);
if (correct !== cases.length) process.exitCode = 1;
