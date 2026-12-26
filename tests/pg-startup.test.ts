import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createStore, Store } from "../apps/server/src/db.ts";
import { remember } from "../apps/server/src/personal.ts";
import { drainPage, incrementalLegacyScan } from "../apps/server/src/pg-bootstrap.ts";
import { boundedCoverage } from "../apps/server/src/pg-bounded.ts";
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

test("a superseded source revision cannot hold the library unavailable after a tail drain", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text,ADD COLUMN vector_revision integer,ADD COLUMN search_terms text[]",
  );
  // Seed the revision keys left by the PostgreSQL triggers in the test database.
  const owner = "library-check";
  for (const [i, value] of ["旧地点", "新地点"].entries()) {
    await remember(db, owner, {
      expected: i,
      key: "会议:会场",
      value,
      from: "2024-03-0" + (i + 1) + "T08:00:00Z",
    });
  }
  // Model the state after both scheduled events have been acknowledged:
  // only the latest revision has been published, an older marker survives.
  await db.query("UPDATE memory_outbox SET processed_at=now() WHERE owner=$1", [owner]);
  await db.query(
    "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms='{}' WHERE owner=$1",
    [owner],
  );
  await db.query(
    "INSERT INTO memory_projection_tail VALUES($1,'default',1) ON CONFLICT DO NOTHING",
    [owner],
  );
  const readiness = () => boundedCoverage(db, owner, "default", "test");
  assert.deepEqual(await readiness(), { pending: false, boundary: true, incomplete: true });
  assert.equal(await drainPage(db), 1);
  assert.deepEqual(await readiness(), { pending: false, boundary: false, incomplete: false });
  assert.equal(await drainPage(db), 0);
  assert.deepEqual(
    (await db.query("SELECT revision FROM memory_projection WHERE owner=$1", [owner])).rows,
    [{ revision: 2 }],
  );
  // An actual gap, by contrast, must schedule a repair and remain unavailable.
  await db.query("DELETE FROM memory_projection WHERE owner=$1", [owner]);
  await db.query("INSERT INTO memory_projection_tail VALUES($1,'default',2)", [owner]);
  assert.equal(await drainPage(db), 1);
  assert.deepEqual(await readiness(), { pending: true, boundary: true, incomplete: true });
});
