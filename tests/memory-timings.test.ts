import assert from "node:assert/strict";
import { test } from "node:test";
import { Timings } from "../benchmarks/memory-scale-b/timings.ts";

test("bounded latency windows keep the nearest rank, reset and reject interruptions", () => {
  const data = new Timings();
  assert.equal(data.quantile(95), null);
  for (const n of [0, 1999.99, 2000, 2000.1, 59999.99, 60000]) data.push(n);
  assert.deepEqual(data.summary(), { n: 6, p50: 2000, p95: 60000, p99: null, max: 60000 });
  for (const bad of [NaN, -1, Infinity, 60001]) assert.throws(() => data.push(bad), RangeError);
  data.clear();
  const arr = Array.from({ length: 250017 }, (_, i) => ((i * 149) % 510000) / 16);
  for (const n of arr) data.push(n);
  arr.sort((a, b) => a - b);
  assert.equal(data.length, arr.length);
  for (const pct of [1, 50, 95, 99, 100]) {
    const exact = arr[Math.ceil((pct * arr.length) / 100) - 1];
    assert(Math.abs(data.quantile(pct)! - exact) <= 0.5);
  }
  assert.equal(data.max, arr.at(-1));
});
