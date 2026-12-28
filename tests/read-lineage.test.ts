import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fact } from "../apps/server/src/personal.ts";
import { orderedRoots } from "../apps/server/src/pg-lookup.ts";

test("cover distinct verified origins alongside the current conclusion", () => {
  function row(revision: number, day: number, parent?: Fact) {
    const date = new Date(Date.UTC(2025, 0, day)).toISOString();
    return {
      revision,
      key: "fact-" + revision,
      known: date,
      from: date,
      depends: parent ? [{ key: parent.key, revision: parent.revision }] : [],
    } as Fact;
  }
  const a = row(1, 1),
    b = row(2, 2),
    c = row(3, 3);
  const newest = row(10, 10, c),
    first = row(5, 5, c),
    original = row(9, 9, a);
  const independent = row(7, 7, b),
    duplicate = row(8, 8, a),
    unrelated = row(6, 6, c);
  const roots = [newest, first, original, independent, duplicate, unrelated];
  const visible = new Map([
    [1, a],
    [2, b],
    [3, c],
  ]);
  assert.deepEqual(orderedRoots(roots, undefined, visible).slice(0, 4), [
    original,
    newest,
    first,
    independent,
  ]);
  assert.equal(orderedRoots(roots)[0], newest);
  visible.set(1, { ...a, key: "hidden-version" });
  assert.equal(orderedRoots(roots, undefined, visible)[0], independent);
  visible.delete(2);
  assert.equal(orderedRoots(roots, undefined, visible)[0], newest);
});
