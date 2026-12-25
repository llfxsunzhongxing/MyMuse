import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Store } from "../apps/server/src/db.ts";
import { incrementalLegacyScan } from "../apps/server/src/pg-bootstrap.ts";
import { schemaLock, withSchemaLock } from "../apps/server/src/pg-schema.ts";

test("schema lock and installation share a transaction, and failed DDL propagates", async () => {
  const seen: string[] = [];
  const outside = async (): Promise<never> => {
    throw Error("pool used during migration");
  };
  const tx = new Store({
    query: async (sql) => {
      seen.push(sql);
      if (sql.includes("CREATE OR REPLACE FUNCTION")) throw Error("migration interrupted");
      return { rows: [] };
    },
    exec: outside,
    close: outside,
  });
  const db = new Store({ query: outside, exec: outside, close: outside }, async (fn) => {
    seen.push("begin");
    try {
      const result = await fn(tx);
      seen.push("commit");
      return result;
    } catch (e) {
      seen.push("rollback");
      throw e;
    }
  });
  await assert.rejects(incrementalLegacyScan(db), /migration interrupted/);
  assert.match(schemaLock, /pg_advisory_xact_lock\(/);
  assert.match(seen[2], /CREATE OR REPLACE TRIGGER mymuse_capture_source/);
  assert.deepEqual(seen.slice(0, 2), ["begin", schemaLock]);
  assert.equal(seen[3], "rollback");
  await withSchemaLock(db, (client) => client.query("CREATE TABLE retry()"));
  assert.deepEqual(seen.slice(4), ["begin", schemaLock, "CREATE TABLE retry()", "commit"]);
});
