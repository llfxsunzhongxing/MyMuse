import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { boundedQuery, sparseQuery } from "../apps/server/src/pg-memory.ts";
import { trackVectorSql } from "../benchmarks/memory-scale-b/pg-query-stats.ts";

function fixture(failure?: Error) {
  let attempts = 0;
  const store = {
    transaction: async <T>(fn: (tx: Store) => Promise<T>) =>
      fn({
        query: async (sql: string) => {
          if (sql === sparseQuery) {
            attempts++;
            if (failure) throw failure;
          }
          return { rows: [] };
        },
      } as unknown as Store),
  } as unknown as Store;
  return { store, attempts: () => attempts };
}

test("vector timing counts submitted SQL separately from exact reference and setup", async () => {
  const { store } = fixture();
  let control = false;
  const result = trackVectorSql(store, () => ({ index: 3, control }));
  await store.transaction(async (tx) => {
    await tx.query("SET LOCAL statement_timeout='3500ms'");
    await tx.query("SELECT 1");
    await tx.query(boundedQuery(false));
    await tx.query(boundedQuery(false, true));
    control = true;
    await tx.query(sparseQuery);
    await tx.query("SET LOCAL statement_timeout='90s'");
    await tx.query(boundedQuery(true));
  });
  const times = result();
  assert.equal(times.count, 3);
  assert.equal(times.controls, 1);
  assert.equal(times.failures + times.cancellations + times.unbudgeted, 0);
  assert(times.p50 <= times.p95 && times.p95 <= times.p99 && times.p99 <= times.max);
});

test("a timeout budget cannot leak from a previous transaction or be silently relaxed", async () => {
  for (const override of ["SELECT 1", "SET LOCAL statement_timeout='90s'"]) {
    const { store } = fixture();
    const result = trackVectorSql(store);
    await store.transaction((tx) => tx.query("SET LOCAL statement_timeout='3500ms'"));
    await store.transaction(async (tx) => {
      await tx.query(override);
      await tx.query(boundedQuery(false));
    });
    assert.throws(() => result(), /3500 ms/);
  }
});

test("cancelled SQL is never retried or logged verbatim and fails formal acceptance", async (t) => {
  const error = Object.assign(new Error("private database message"), { code: "57014" });
  const { store, attempts } = fixture(error);
  const warnings = t.mock.method(console, "error", () => {});
  const result = trackVectorSql(store, () => ({ index: 17, control: true }));
  await assert.rejects(
    store.transaction(async (tx) => {
      await tx.query("SET LOCAL statement_timeout='3500ms'");
      await tx.query(sparseQuery, ["private vector"]);
    }),
    (e) => e === error,
  );
  assert.equal(attempts(), 1);
  assert.throws(() => result(), /formal run/);
  const stats = result(true);
  assert.equal(stats.failures, 1);
  assert.equal(stats.cancellations, 1);
  const messages = warnings.mock.calls[0].arguments.join(" ");
  assert.match(messages, /"index":17,"path":"control","cancelled":true/);
  assert.doesNotMatch(messages, /private|memory_chunks/);
});
