// Rebuild the application request for both permutations. No provider calls,
// no labels, no prompts printed and no reuse of a response as a new decision.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { judgeRetrievedMemory } from "../../apps/server/src/suggest.ts";
import { retrievalDigest } from "../../benchmarks/memory-scale-b/pg-provenance.ts";

const dir = process.argv[2];
assert(dir, "Pass the private development folder");
const digest = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const inputs = await readFile(join(dir, "inputs-development.jsonl"));
assert.equal(digest(inputs), "d246ce495fcfc8b357951a394a6430e59382660a81eda900989ffd8e493c81eb");
const log = await readFile(join(dir, "results-order-initial.jsonl"));
const lines = (b: Buffer) =>
  b
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((s) => JSON.parse(s));
const panel = lines(inputs);
const [header, ...results] = lines(log);
const end = results.pop();
assert(header.split === "development" && header.orderCheck === "initial");
assert(header.inputs === digest(inputs) && header.model === "deepseek-chat");
assert(end.done === 100 && panel.length === 100 && results.length === 100);
const expected = new Map<number, string>(results.map((r) => [r.id, r.attempts[0].request]));
const payloads: string[] = [];
const offline: typeof fetch = async (_url, options) => {
  assert(typeof options?.body === "string");
  payloads.push(digest(options.body));
  return new Response(null, { status: 503 });
};
process.env.MYMUSE_MEMORY_API_KEY = "offline";
process.env.MYMUSE_MEMORY_MODEL = "deepseek-chat";
globalThis.fetch = async () => {
  throw Error("Network disabled in offline verification");
};
for (const [i, row] of panel.entries()) {
  const pair = row.prior.map((value: string, j: number) => ({ key: "record-" + j, value }));
  assert.equal(pair.length, 2);
  for (const input of [pair, [...pair].reverse()]) {
    const seen = payloads.length;
    const response = await judgeRetrievedMemory(row.observation, input, offline);
    assert.equal(response, undefined);
    assert.equal(payloads.length, seen + 1);
    assert.equal(payloads[seen], expected.get(i));
  }
}
console.log(
  JSON.stringify({
    format: "mymuse.canonical-requests.development.v1",
    inputs: digest(inputs),
    baseline: digest(log),
    searchHash: await retrievalDigest(),
    requestsChecked: payloads.length,
    matchingPairs: panel.length,
    externalCalls: 0,
  }),
);
