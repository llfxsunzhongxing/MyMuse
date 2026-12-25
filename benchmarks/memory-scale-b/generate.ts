import { mkdir, open, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateCorpus, manifestFor } from "./generator.ts";

function argument(name: string, fallback?: string) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return process.argv[index + 1];
}

const count = Number(argument("count", "100000"));
const seed = Number(argument("seed", "20261219"));
const mode = argument("mode", "capacity");
if (mode !== "capacity" && mode !== "history") throw new Error("Unknown mode");
const version = argument("version", "corpus-v4") as string;
const out = resolve(argument("out", "D:/MyMuse-work/memory-scale-b/corpus") as string);
if (!Number.isSafeInteger(count) || count < 80 || count > 2000000)
  throw new Error("--count must be between 80 and 2000000");
if (!Number.isSafeInteger(seed)) throw new Error("--seed must be a number");

const started = performance.now();
const generated = generateCorpus({ count, seed, mode });
const manifest = manifestFor(generated, { count, seed, mode, version });
await mkdir(out, { recursive: true });
const suffix = `${mode}-${count}-s${seed}`;
const corpusPath = join(out, `corpus-${suffix}.jsonl`);
const queriesPath = join(out, `queries-${suffix}.jsonl`);
const statsPath = join(out, `stats-${suffix}.json`);
const manifestPath = join(out, `manifest-${suffix}.json`);
const samplePath = join(out, `sample-review-${suffix}.json`);
const queryText = generated.queries.map((query) => JSON.stringify(query)).join("\n") + "\n";
const output = await open(corpusPath, "wx");
try {
  for (let i = 0; i < generated.records.length; i += 1024) {
    await output.writeFile(
      generated.records
        .slice(i, i + 1024)
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
  }
} finally {
  await output.close();
}
await writeFile(queriesPath, queryText, { encoding: "utf8", flag: "wx" });
await writeFile(statsPath, JSON.stringify(generated.stats, null, 2), {
  encoding: "utf8",
  flag: "wx",
});
await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx" });
await writeFile(
  samplePath,
  JSON.stringify(
    {
      version,
      seed,
      mode,
      count,
      note: "每领域至少 30 条抽查样例；模板痕迹与语义问题需人工复核，本文件只保存合成文本。",
      samples: generated.stats.sampleReview,
    },
    null,
    2,
  ),
  { encoding: "utf8", flag: "wx" },
);
console.log(
  JSON.stringify(
    {
      out,
      mode,
      count,
      seed,
      records: generated.records.length,
      queries: generated.queries.length,
      corpusPath,
      queriesPath,
      statsPath,
      manifestPath,
      samplePath,
      corpusSha256: manifest.corpusSha256,
      queriesSha256: manifest.queriesSha256,
      duplicates: generated.stats.duplicates,
      current: generated.stats.current,
      length: generated.stats.length,
      elapsedMs: Math.round(performance.now() - started),
    },
    null,
    2,
  ),
);
