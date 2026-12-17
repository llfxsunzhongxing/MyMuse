import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

const source = readFileSync(new URL("./memory-retrieval.json", import.meta.url), "utf8")
  .trim()
  .replaceAll("\r\n", "\n");
const cases = z
  .array(z.tuple([z.string(), z.string(), z.string()]))
  .length(24)
  .parse(JSON.parse(source));
const key = process.env.DEEPSEEK_API_KEY;
if (!key || !process.argv.includes("--live")) throw Error("Requires --live and DEEPSEEK_API_KEY");
const batch = JSON.parse(
  execFileSync(
    process.env.PYTHON_BIN || "python",
    ["-B", "benchmarks/vector_retrieval.py", "--shortlist"],
    { encoding: "utf8" },
  ),
);
if (batch.sha256 !== createHash("sha256").update(source).digest("hex"))
  throw Error("Fixture mismatch");
const lists = z.array(z.array(z.string()).length(8)).length(cases.length).parse(batch.shortlist);
async function pick(i: number) {
  const list = lists[i];
  const [question, target] = cases[i];
  let selected: string | undefined;
  try {
    const response = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-chat",
        temperature: 0,
        max_tokens: 80,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              '选择最能直接回答问题的个人记忆。核对物品、主体、用途和时间。仅输出 JSON {"index":整数}，编号从0开始，均不适用选-1。',
          },
          {
            role: "user",
            content: JSON.stringify({
              question,
              candidates: list.map((text, index) => ({ index, text })),
            }),
          },
        ],
      }),
    });
    if (response.ok) {
      const data = await response.json();
      const index = z.int().min(-1).max(7).parse(JSON.parse(data.choices[0].message.content).index);
      selected = list[index] ?? "";
    }
  } catch {
    /* An unavailable decision is a miss. */
  }
  return {
    id: i + 1,
    rank: list.indexOf(target) + 1,
    answered: selected !== undefined,
    correct: selected === target,
  };
}
const outcomes = [];
for (let i = 0; i < cases.length; i += 3)
  outcomes.push(...(await Promise.all([pick(i), pick(i + 1), pick(i + 2)])));
const correct = outcomes.filter((o) => o.correct).length;
console.log(
  JSON.stringify(
    { synthetic: true, sha256: batch.sha256, model: "deepseek-chat", correct, outcomes },
    null,
    2,
  ),
);
if (correct !== cases.length) process.exitCode = 1;
