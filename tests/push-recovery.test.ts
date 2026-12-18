import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { followGoals } from "../apps/server/src/followup.ts";
import { remember } from "../apps/server/src/personal.ts";
import { deliverPush, pushSettings } from "../apps/server/src/push.ts";
import { taskEvidence } from "../apps/server/src/task-evidence.ts";

const hour = 3600000,
  minute = 60000;
const due = Math.floor(Date.now() / 86400000) * 86400000 + 49 * hour;
const owner = "offline",
  key = randomBytes(32).toString("base64");
const goal = {
  layer: "goal",
  key: "承诺:" + "a".repeat(24),
  value: "synthetic",
  due: new Date(due).toISOString(),
};
async function fixture(t: TestContext, disk = false) {
  const old = process.env.MYMUSE_PUSH;
  process.env.MYMUSE_PUSH = "true";
  const dataDir = disk ? await mkdtemp(join(tmpdir(), "mymuse-outbox-")) : undefined;
  let db = await createStore({ dataDir });
  t.after(async () => {
    if (old === undefined) delete process.env.MYMUSE_PUSH;
    else process.env.MYMUSE_PUSH = old;
    await db.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  await pushSettings(db, owner, key, {
    action: "enable",
    token: "ExpoPushToken[synthetic-restart]",
  });
  await remember(db, owner, { ...goal, expected: 0 });
  return {
    get db() {
      return db;
    },
    async restart() {
      await db.close();
      db = await createStore({ dataDir });
    },
    async status() {
      return (await taskEvidence(db, owner, 1))?.reminders[0]?.delivery;
    },
  };
}
test("offline queue survives disk reopen, silent night and competing wake sweeps", async (t) => {
  const f = await fixture(t, true);
  await followGoals(f.db, due);
  let calls = 0;
  const send: typeof fetch = async () => {
    calls++;
    if (calls === 1) throw new Error("offline", { cause: { code: "EAI_AGAIN" } });
    if (calls === 2) return new Response(null, { status: 429, headers: { "Retry-After": "300" } });
    return Response.json({ data: [{ status: "ok", id: "only" }] });
  };
  const run = (at: number) => deliverPush(f.db, key, at, send);
  await run(due);
  assert.equal(await f.status(), "queued");
  await f.restart();
  await run(due + minute - 1);
  assert.equal(calls, 1);
  await run(due + minute);
  await run(due + 5 * minute);
  await run(due + 15 * hour);
  assert.equal(calls, 2);
  const morning = due + 23 * hour;
  await Promise.all([run(morning), run(morning)]);
  await run(morning);
  assert.equal(calls, 3);
  assert.equal(await f.status(), "ticket");
  assert.equal((await taskEvidence(f.db, owner, 1))?.reminders[0]?.tries, 3);
  await followGoals(f.db, due + 48 * hour);
  assert.equal((await f.db.list(owner, "notifications")).length, 1);
  await followGoals(f.db, morning + 48 * hour);
  assert.equal((await f.db.list(owner, "notifications")).length, 2);
  assert.equal((await f.db.list(owner, "push-log")).length, 1);
});
test("completion while disconnected cancels outstanding delivery", async (t) => {
  const f = await fixture(t);
  await followGoals(f.db, due);
  let calls = 0;
  const fail: typeof fetch = async () => {
    calls++;
    throw Object.assign(Error(), { code: "ENETUNREACH" });
  };
  await deliverPush(f.db, key, due, fail);
  assert.equal(await f.status(), "queued");
  await remember(f.db, owner, { ...goal, status: "done", expected: 1 }, undefined, 1);
  for (const at of [due + 2 * minute, due + 72 * hour]) {
    await followGoals(f.db, at);
    await deliverPush(f.db, key, at, fail);
  }
  assert.equal(calls, 1);
  assert.equal(await f.status(), "cancelled");
});
test("late wake reconstructs due notice, recovers after another sleep, never replays uncertain send", async (t) => {
  const f = await fixture(t);
  await followGoals(f.db, due - minute);
  assert.equal(await f.status(), undefined);
  await followGoals(f.db, due + 3 * hour);
  let calls = 0,
    ttl = 0;
  const lost: typeof fetch = async (_, init) => {
    calls++;
    ttl = JSON.parse(String(init?.body))[0].ttl;
    throw Object.assign(Error(), { code: "ECONNRESET" });
  };
  await deliverPush(f.db, key, due + 14 * hour - minute, lost);
  await deliverPush(f.db, key, due + 24 * hour, lost);
  assert.equal(ttl, 60);
  assert.equal(calls, 1);
  assert.equal(await f.status(), "unknown");
});
test("completion during claim wins before provider I/O", async (t) => {
  const f = await fixture(t);
  await followGoals(f.db, due);
  const swap = f.db.compareAndSwap.bind(f.db);
  let completed = false;
  f.db.compareAndSwap = async <T>(
    o: string,
    k: string,
    id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => {
    const result = await swap<T>(o, k, id, expected, patch);
    if (result && k === "push-log" && patch.status === "sending") {
      await remember(f.db, owner, { ...goal, status: "done", expected: 1 }, undefined, 1);
      completed = true;
    }
    return result;
  };
  let calls = 0;
  await deliverPush(f.db, key, due, async () => {
    calls++;
    return Response.json({});
  });
  assert.equal(completed, true);
  assert.equal(calls, 0);
  assert.equal(await f.status(), "cancelled");
  assert.equal((await taskEvidence(f.db, owner, 1))?.reminders[0]?.sent, null);
});

test("restart cannot replay an interrupted in-flight submission", async (t) => {
  const f = await fixture(t, true);
  await followGoals(f.db, due);
  let calls = 0;
  const unreachable: typeof fetch = async () => {
    calls++;
    throw Object.assign(Error(), { code: "ECONNREFUSED" });
  };
  await deliverPush(f.db, key, due, unreachable);
  const [row] = await f.db.list<{ id: string }>(owner, "push-log");
  await f.db.compareAndSwap(owner, "push-log", row.id, { status: "queued" }, { status: "sending" });
  await f.restart();
  await deliverPush(f.db, key, due + 2 * minute, unreachable);
  assert.equal(await f.status(), "unknown");
  assert.equal(calls, 1);
});
