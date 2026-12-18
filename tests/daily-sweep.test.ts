import assert from "node:assert/strict";
import test from "node:test";
import { recordDailySweep } from "../apps/server/src/daily-sweep.ts";
import { createStore } from "../apps/server/src/db.ts";

test("sweep coverage counts a five-minute window once and leaves sleep gaps empty", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const at = Date.parse("2026-12-18T15:55:00Z");
  await Promise.all([recordDailySweep(db, at), recordDailySweep(db, at + 60_000)]);
  await recordDailySweep(db, at + 600_000);
  await recordDailySweep(db, at + 7 * 86400000);
  const rows = await db.list<{ slot: number }>("system", "daily-sweep");
  const first = at / 300000;
  assert.deepEqual(
    rows.map((r) => r.slot).sort((a, b) => a - b),
    [first, first + 2],
  );
});
