// Benchmarks only. Observe the transaction actually submitted to pg, including
// cancelled reads that the application deliberately converts to a safe pause.
import { strict as assert } from "node:assert";
import type { Store } from "../../apps/server/src/db.ts";
import { boundedQuery, sparseQuery } from "../../apps/server/src/pg-memory.ts";

type Position = { index?: number; control?: boolean };

export function trackVectorSql(db: Store, position: () => Position = () => ({})) {
  const statements = new Set([boundedQuery(false), boundedQuery(false, true), sparseQuery]);
  const transaction = db.transaction.bind(db);
  const elapsed: number[] = [];
  let failures = 0;
  let cancellations = 0;
  let controls = 0;
  let unbudgeted = 0;
  db.transaction = <T>(fn: (tx: Store) => Promise<T>) =>
    transaction((tx) => {
      const query = tx.query.bind(tx);
      let budgeted = false;
      tx.query = async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        if (sql.startsWith("SET LOCAL statement_timeout")) {
          const response = await query<R>(sql, params);
          budgeted = sql === "SET LOCAL statement_timeout='3500ms'";
          return response;
        }
        if (!statements.has(sql)) return query<R>(sql, params);
        const { index, control } = position();
        if (control) controls++;
        if (!budgeted) unbudgeted++;
        const start = performance.now();
        try {
          return await query<R>(sql, params);
        } catch (error) {
          failures++;
          const cancelled = error instanceof Error && "code" in error && error.code === "57014";
          if (cancelled) cancellations++;
          // Never print parameters, user content, connection strings or server messages.
          console.error(
            "Vector SQL failure",
            JSON.stringify({
              index,
              path: control ? "control" : "live",
              cancelled,
              ms: Math.round(performance.now() - start),
            }),
          );
          throw error;
        } finally {
          elapsed.push(performance.now() - start);
        }
      };
      return fn(tx);
    });

  return (diagnostic = false) => {
    const sorted = [...elapsed].sort((a, b) => a - b);
    const percentile = (q: number) =>
      sorted.length ? Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(3)) : 0;
    assert.equal(unbudgeted, 0, "Vector SQL did not use the original 3500 ms limit");
    if (!diagnostic) assert.equal(failures, 0, "A vector query failed in a formal run");
    return {
      count: sorted.length,
      controls,
      failures,
      cancellations,
      unbudgeted,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: percentile(1),
    };
  };
}
