import assert from "node:assert/strict";
import test from "node:test";
import { recordDailySweep, sweepGaps } from "../apps/server/src/daily-sweep.ts";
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
test("outage evidence joins adjacent slots, ignores superseded plans and counts later notices once", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const at = Date.parse("2026-12-18T15:50:00Z");
  const slot = 300000;
  await recordDailySweep(db, at);
  await recordDailySweep(db, at + 3 * slot);
  const plan = async (rev: number, k: string, due: number, known: number) => {
    await db.query(
      `INSERT INTO personal_events(owner,agent_id,revision,fact_key,known_at,valid_time,data)
 VALUES('local-user','default',$1,$2,$3,tstzrange($3,NULL,'[)'),$4::jsonb)`,
      [
        rev,
        "承诺:" + k,
        new Date(known + rev).toISOString(),
        JSON.stringify({
          layer: "goal",
          status: "active",
          due: new Date(due).toISOString(),
          value: "private",
        }),
      ],
    );
  };
  await plan(1, "a", at + slot, at);
  await plan(2, "b", at + slot, at);
  await plan(3, "b", at + 3 * slot, at + 1000);
  await plan(4, "c", at + slot, at + 2 * slot);
  await plan(5, "a", at + 5 * slot, at + 2 * slot);
  await plan(6, "d", at + 4 * slot, at + 2 * slot);
  for (const id of ["one", "two"])
    await db.insertIfAbsent("local-user", "notifications", {
      id,
      topic: "承诺:a",
      goalRevision: 1,
      createdAt: new Date(at + 3 * slot).toISOString(),
    });
  const gaps = await sweepGaps(db, at + 5 * slot + 100);
  assert.deepEqual(gaps, [
    {
      start: new Date(at + slot),
      end: new Date(at + 3 * slot),
      minutes: 10,
      due: 1,
      withNotice: 1,
    },
    {
      start: new Date(at + 4 * slot),
      end: new Date(at + 5 * slot),
      minutes: 5,
      due: 1,
      withNotice: 0,
    },
  ]);
});
