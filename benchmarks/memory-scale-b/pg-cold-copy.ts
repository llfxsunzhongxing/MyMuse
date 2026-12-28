// Run only against the throw-away, disjoint database created by cold_copy.py.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createStore } from "../../apps/server/src/db.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = new URL(databaseUrl);
assert(url.port === "25489" && url.pathname === "/mymuse_capacity1m");
const copy = process.env.MYMUSE_COLD_COPY!;
assert(/^mymuse_cold_[a-f0-9]{16}$/u.test(copy));
url.pathname = "/" + copy;
const encoder = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/u.test(encoder));
const data = await readFile(
  "D:/MyMuse-work/memory-scale-b/corpus/scale301/scoped-queries-capacity-1000000-s20261221.jsonl",
);
assert.equal(
  createHash("sha256").update(data).digest("hex"),
  "a41890ebb6f3bf4dadad3622622e66a51cb69d19d14b52aab02e62a373f1f460",
);
const items = data
  .toString()
  .trim()
  .split("\n")
  .map((s) => JSON.parse(s))
  .filter((q) => q.answerable && !/[a-z]{2}-\d{4}-\d{5}/iu.test(q.query))
  .slice(0, 24);
const started = performance.now();
const db = await createStore({ databaseUrl: url.href });
try {
  const r = await db.query<{ oid: string }>(
    "SELECT oid::text FROM pg_database WHERE datname=current_database()",
  );
  assert.equal(r.rows[0].oid, process.env.MYMUSE_COLD_OID);
  const models = await Promise.all(Array.from({ length: 8 }, () => preparePg(db, encoder)));
  assert.equal(new Set(models).size, 1);
  const prepared = performance.now() - started;
  const vector = trackVectorSql(db, () => ({ index: 0 }));
  const times: number[] = [];
  for (let i = 0; i < items.length; i += 8) {
    const group = await Promise.allSettled(
      items.slice(i, i + 8).map(async (q) => {
        const t = performance.now();
        const reply = await suggest(db, "local-user", { text: q.query }, encoder);
        assert(
          reply.retrieval?.bounded && !reply.retrieval.actionsPaused && !reply.retrieval.degraded,
        );
        return performance.now() - t;
      }),
    );
    for (const outcome of group) times.push(outcome.status === "fulfilled" ? outcome.value : -1);
  }
  const result = {
    prepared,
    times,
    vector: vector(true),
    elapsed: performance.now() - started,
    model: models[0],
  };
  console.log(JSON.stringify(result));
  assert(
    times.length === 24 &&
      times.every((t) => t >= 0) &&
      result.vector.count >= 24 &&
      !result.vector.cancellations &&
      !result.vector.failures &&
      !result.vector.unbudgeted,
  );
} finally {
  await db.close();
}
