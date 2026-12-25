import assert from "node:assert/strict";
import { test } from "node:test";
import {
  generateCorpus,
  LENGTH_BUCKETS,
  normalizeForDuplicate,
} from "../benchmarks/memory-scale-b/generator.ts";

for (const mode of ["capacity", "history"] as const) {
  test(mode + " queries bind positives and negatives to the correct authority", () => {
    const { queries, records, stats } = generateCorpus({ count: 2000, seed: 20261225, mode });
    const byId = new Map(records.map((r) => [r.id, r]));
    const bands = new Map(LENGTH_BUCKETS.map((b) => [b.name, b]));
    let near = 0;
    for (const record of records) {
      const range = bands.get(record.lengthBucket);
      assert(range && record.value.length >= range.min && record.value.length <= range.max);
      assert(record.value.includes(record.topic));
      assert(!/[{}]/.test(record.value));
      assert.equal(record.aliases[3], record.value.slice(0, 16));
      assert(record.text.includes(record.value));
      const parts = record.value.split("；").map((s) => s.trim());
      assert(parts.every(Boolean));
      assert.equal(new Set(parts).size, parts.length);
      for (const m of record.value.matchAll(/[A-Z]{2}-\d{4}-\d{5}/g)) {
        assert.equal(m[0], record.businessId);
      }
      if (record.intentionalNearDuplicate) {
        near++;
        const original = byId.get(record.nearDuplicateOf ?? "");
        assert(original && !original.intentionalNearDuplicate);
        assert.equal(original.lengthBucket, record.lengthBucket);
        assert.equal(original.domain, record.domain);
        assert.equal(original.topic, record.topic);
        assert.notEqual(original.value, record.value);
      }
    }
    assert(near > 0);
    const dupe = stats.duplicates;
    assert.equal(dupe.declaredPairs.checked, near);
    assert.equal(dupe.normalizedRecords, stats.mainRecords);
    assert.equal(dupe.excludedBait, records.length - stats.mainRecords);
    const texts = records
      .filter((r) => r.owner !== "bait-user")
      .map((r) => normalizeForDuplicate(r.value));
    const exact = texts.length - new Set(texts).size;
    assert.equal(dupe.normalizedExactRate, exact / texts.length);
    assert.equal(
      normalizeForDuplicate("编号 AB-2026-01001"),
      normalizeForDuplicate("编号 ZZ-2025-78196"),
    );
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
