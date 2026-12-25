import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkText } from "../apps/server/src/memory-projection.ts";
import { referenceContinuation } from "../apps/server/src/reference-continuation.ts";

const prefix = "装裱作坊展品签收编号";
const query = "能查到装裱作坊展品签收编号吗？";
const code = "PI-2024-92342";
const sources = [31, 32].map((revision) => ({
  fact: { source: "同一份合成合同", layer: "fact", revision },
}));
const passages = (offset: number) => {
  const start = "🔍" + "页".repeat(192 - prefix.length - 1 - offset);
  const [left, right] = chunkText(start + prefix + code + "。其余费用另计。");
  return [
    { revision: 31, value: left },
    { revision: 32, value: right },
  ];
};
test("only an existing, complete overlapping passage can outrank a partial reference", () => {
  for (let i = 0; i < code.length; i++) {
    const rows = passages(i);
    const control = structuredClone(rows);
    assert.equal(referenceContinuation(query, rows, sources), 1, "cut " + i);
    assert.deepEqual(rows, control);
    assert.equal(
      referenceContinuation(query, [rows[0], { revision: 88, value: "无关" }, rows[1]], sources),
      2,
    );
  }
  assert.equal(referenceContinuation(query, passages(code.length), sources), undefined);
  assert.equal(referenceContinuation(query, passages(code.length + 1), sources), undefined);
});
test("never reconstruct an identifier from separate, ambiguous, unrelated or retired passages", () => {
  const [a, b] = passages(5);
  const probe = (phrase: string, list = [a, b], scope = sources) =>
    referenceContinuation(phrase, list, scope);
  assert.equal(probe(query, [a]), undefined);
  assert.equal(probe(query, [a, { ...b, revision: 47 }]), undefined);
  assert.equal(probe(query, [a, { ...b, value: b.value.replace("92342", "923") }]), undefined);
  assert.equal(
    probe(query, [a, b, { revision: 33, value: b.value.replace("92342", "12345") }]),
    undefined,
  );
  assert.equal(probe(query, [a, { ...b, value: "变" + b.value.slice(1) }]), undefined);
  assert.equal(probe("请问场馆几点开门？"), undefined);
  assert.equal(probe("这份材料上的签收编号呢？"), undefined);
  assert.equal(probe(query + code), undefined);
  assert.equal(probe(query, [a, b], sources.slice(0, 1)), undefined);
  for (const patch of [{ source: "另一份文件" }, { layer: "conclusion" }, { source: "" }]) {
    const other = structuredClone(sources);
    other[1].fact = { ...other[1].fact, ...patch };
    assert.equal(probe(query, [a, b], other), undefined);
  }
});
