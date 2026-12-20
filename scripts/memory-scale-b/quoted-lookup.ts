// Offline synthetic capacity probes. Reuse the server's literal matcher.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { literalLookup } from "../../apps/server/src/memory-rank.ts";
type Row = {
  owner: string;
  agentId: string;
  factKey: string;
  revision: number;
  text: string;
  status: string;
  validFrom: string;
  validUntil: string | null;
  knownAt: string;
  suspends: string[];
  depends: { key: string; revision: number }[];
};
type Query = {
  id: string;
  query: string;
  category: string;
  owner: string;
  agentId: string;
  validAt: string;
  knownAt: string;
  allowedVersions: { key: string; revision: number }[];
  mustExcludeVersions: { key: string; revision: number }[];
};
async function read<T>(path: string): Promise<T[]> {
  return (await readFile(path, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}
const rows = await read<Row>(process.argv[2]);
const queries = (await read<Query>(process.argv[3])).filter((q) => q.category === "similar-entity");
assert(queries.length > 0);
const stats = {
  total: queries.length,
  skipped: 0,
  uniqueCorrect: 0,
  ambiguous: 0,
  missing: 0,
  wrongUnique: 0,
  excludedUnique: 0,
};
const scopes = new Map<string, Row[]>();
for (const q of queries) {
  const key = JSON.stringify([q.owner, q.agentId, q.validAt, q.knownAt]);
  let visible = scopes.get(key);
  if (!visible) {
    visible = rows.filter((r) => r.owner === q.owner && r.agentId === q.agentId);
    const keys = new Set(visible.map((r) => r.factKey));
    assert(
      keys.size === visible.length &&
        visible.every(
          (r) =>
            r.status === "active" &&
            r.revision === 1 &&
            !r.validUntil &&
            r.validFrom <= q.validAt &&
            r.knownAt <= q.knownAt &&
            !r.suspends.length &&
            r.depends.every((d) => d.revision === 1 && keys.has(d.key)),
        ),
      "Use active capacity data only",
    );
    scopes.set(key, visible);
  }
  const lookup = literalLookup(q.query);
  if (!lookup) {
    stats.skipped++;
    continue;
  }
  const results = visible.filter((r) => lookup(r.text));
  if (results.length === 0) {
    stats.missing++;
    continue;
  }
  if (results.length !== 1) {
    stats.ambiguous++;
    continue;
  }
  const same = (v: { key: string; revision: number }) =>
    v.key === results[0].factKey && v.revision === results[0].revision;
  if (q.allowedVersions.some(same)) stats.uniqueCorrect++;
  else stats.wrongUnique++;
  if (q.mustExcludeVersions.some(same)) stats.excludedUnique++;
}
console.log(JSON.stringify(stats));
assert.equal(stats.wrongUnique + stats.excludedUnique, 0);
assert(stats.uniqueCorrect > 0);
