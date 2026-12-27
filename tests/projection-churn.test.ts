import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { remember, snapshot, usable } from "../apps/server/src/personal.ts";

test("fact-only writes skip retired contact history, even on a pool shared with dependent goals", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "projection";
  let expected = 0;
  async function write(key: string, value: string, props: Record<string, unknown> = {}) {
    expected = (await remember(db, owner, { key, value, expected, ...props })).revision;
  }
  async function compare(key: string, active: boolean) {
    const {
      rows: [row],
    } = await db.query<{ usable: boolean }>(
      `SELECT usable FROM memory_projection WHERE owner=$1 AND agent_id='default' AND fact_key=$2`,
      [owner, key],
    );
    const fact = (await snapshot(db, owner)).facts.find((f) => f.key === key);
    assert(fact);
    assert.equal(usable(fact), active);
    assert.equal(row.usable, active);
  }
  await write("办公邮箱", "old@example.invalid");
  await write("开票", "抄送 old@example.invalid", { layer: "goal" });
  await write("办公邮箱", "current@example.invalid");
  await compare("开票", false);
  // Every database transaction can have its own Store object. Observe SQL
  // through the transaction wrapper rather than counting pool calls only.
  let scans = 0;
  const transaction = db.transaction.bind(db);
  db.transaction = <T>(fn: (tx: typeof db) => Promise<T>) =>
    transaction(async (tx) => {
      const original = tx.query.bind(tx);
      tx.query = <R = Record<string, unknown>>(sql: string, args?: unknown[]) => {
        if (sql.includes("SELECT DISTINCT data->>'value' AS value FROM personal_events")) scans++;
        return original<R>(sql, args);
      };
      try {
        return await fn(tx);
      } finally {
        tx.query = original;
      }
    });
  await write("报表", "第1版");
  await write("报表", "第2版");
  await write("偏好", "每周整理", { layer: "profile" });
  assert.equal(scans, 0);
  // The changed key itself has no contact name, but its text references a
  // retired mailbox. Its applicability must be checked on every visit.
  await write("回访", "核对进度", {
    layer: "conclusion",
    nextStep: "写给 old@example.invalid",
    depends: ["报表"],
  });
  assert(scans > 0);
  await compare("回访", false);
  scans = 0;
  await write("报表", "第3版");
  assert(scans > 0);
  await compare("回访", false);
  await write("办公邮箱", "old@example.invalid");
  await compare("开票", true);
  await compare("回访", false); // its pinned prerequisite changed as well
});
