import assert from "node:assert/strict";
import { test } from "node:test";
import { generateCorpus } from "../benchmarks/memory-scale-b/generator.ts";

for (const mode of ["capacity", "history"] as const) {
  test(mode + " queries bind positives and negatives to the correct authority", () => {
    const { queries, records, stats } = generateCorpus({ count: 2000, seed: 20261225, mode });
    const byId = new Map(records.map((r) => [r.id, r]));
    assert.equal(new Set(queries.map((q) => q.id)).size, queries.length);
    assert.equal(Object.keys(stats.sampleReview).length, 8);
    for (const sample of Object.values(stats.sampleReview)) assert.equal(sample.length, 30);
    assert(queries.some((q) => q.category === "cross-scope-bait"));
    assert(queries.some((q) => q.category === "dependency"));
    for (const q of queries) {
      if (mode === "capacity") assert.deepEqual([q.owner, q.agentId], ["scale-user", "default"]);
      assert.equal(q.allowedVersions.length > 0, q.answerable);
      for (const v of q.allowedVersions) {
        const found = byId.get(v.id);
        assert(found);
        assert.deepEqual(
          [found.owner, found.agentId, found.factKey, found.revision],
          [q.owner, q.agentId, v.key, v.revision],
        );
      }
      if (q.category === "cross-scope-bait") {
        const bait = byId.get(q.mustExcludeVersions[0].id);
        assert(bait && q.query.includes(bait.businessId));
        assert(
          !records.some(
            (r) =>
              r.owner === q.owner && r.agentId === q.agentId && r.businessId === bait.businessId,
          ),
        );
      }
    }
  });
}
