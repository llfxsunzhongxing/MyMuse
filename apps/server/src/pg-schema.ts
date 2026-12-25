import type { Store } from "./db.ts";

// One database-local, two-int key shared by the base and vector schema.
// Keep it stable across releases. The two-int key space is disjoint from
// the bigint locks used for per-agent generation maintenance.
export const schemaLock = "SELECT pg_advisory_xact_lock(1297698131, 1)";

export function withSchemaLock<T>(db: Store, install: (tx: Store) => Promise<T>) {
  return db.transaction(async (tx) => {
    // Use the checked-out connection for both the lock and every DDL statement.
    await tx.query(schemaLock);
    return install(tx);
  });
}
