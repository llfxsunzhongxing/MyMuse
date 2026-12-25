// Recompute metrics for already frozen v4 corpora without replacing raw fixtures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { type CorpusRecord, DuplicateAudit } from "./generator.ts";

const input = process.argv[2];
assert.match(basename(input), /^corpus-(capacity|history)-\d+-s\d+\.jsonl$/);
const manifest = JSON.parse(
  await readFile(
    join(
      dirname(input),
      basename(input).replace("corpus-", "manifest-").replace(".jsonl", ".json"),
    ),
    "utf8",
  ),
);
assert.equal(manifest.version, "corpus-v4");
const audit = new DuplicateAudit();
for (const stage of ["add", "match"] as const) {
  const stream = createReadStream(input);
  const sha = createHash("sha256");
  stream.on("data", (data) => sha.update(data));
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    audit[stage](JSON.parse(line) as CorpusRecord);
  }
  assert.equal(sha.digest("hex"), manifest.corpusSha256);
}
const result = audit.report();
assert.equal(result.normalizedRecords, manifest.stats.mainRecords);
assert.equal(
  result.declaredPairs.checked,
  manifest.stats.duplicates.intentionalNearDuplicateRecords,
);
console.log(
  JSON.stringify({
    version: manifest.version,
    mode: manifest.mode,
    corpus: manifest.corpusSha256,
    ...result,
  }),
);
