// Only the synthetic questions are disclosed. No labels or memory values.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { expandQuestion } from "../../apps/server/src/memory-vocabulary.ts";

const holdout = process.argv.includes("--holdout");
const cases = JSON.parse(
  await readFile(
    holdout ? "benchmarks/memory-scale-b/paraphrase-24.json" : "benchmarks/memory-retrieval.json",
    "utf8",
  ),
) as string[][];
const questions = cases.map(([q]) => q);
assert(process.env.MYMUSE_MEMORY_API_KEY && questions.length === 24);
const result: Record<string, string[]> = {};
for (let i = 0; i < questions.length; i += 3) {
  await Promise.all(
    questions.slice(i, i + 3).map(async (q) => {
      const start = performance.now();
      result[q] = await expandQuestion(q);
      console.log(
        JSON.stringify({
          index: questions.indexOf(q),
          terms: result[q].length,
          ms: Math.round(performance.now() - start),
        }),
      );
    }),
  );
}
await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
