import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, Store } from "../apps/server/src/db.ts";
import { coordinateBackgroundMemory } from "../apps/server/src/personal.ts";

test("immediate background writes check gaps and stale versions inside the insert", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const outside = async (): Promise<never> => {
    throw Error("escaped transaction");
  };
  const pool = new Store(
    { query: outside, exec: outside, close: outside },
    (fn) => db.transaction(fn),
    true,
  );
  const save = (expected: number, from?: string) =>
    coordinateBackgroundMemory(pool, "owner", "default", (_tx, append) =>
      append({ expected, key: "receipt", value: "received", source: "test", from }),
    );
  await assert.rejects(save(5), { status: 409 });
  const saved = await save(0);
  assert.equal(saved.revision, 1);
  const check = await db.query<{ matches: boolean }>(
    "SELECT lower(valid_time)=(data->>'from')::timestamptz AS matches FROM personal_events WHERE owner=$1",
    ["owner"],
  );
  assert.deepEqual(check.rows, [{ matches: true }]);
  await assert.rejects(save(0), { status: 409 });
  await assert.rejects(save(3), { status: 409 });
  const dated = "2024-05-03T00:00:00.000Z";
  assert.equal((await save(1, dated)).from, dated);
});
