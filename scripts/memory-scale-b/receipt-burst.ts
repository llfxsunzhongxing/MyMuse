// Compare local repair of ALREADY recorded outcomes. No remote connector, user
// data, approval, dispatch or delivery is exercised. Use a fresh fixture DB.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { ActionService } from "../../apps/server/src/actions.ts";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { AppError } from "../../apps/server/src/errors.ts";
import { repairReceipts, settleGoal } from "../../apps/server/src/goal-receipts.ts";
import { remember, snapshot } from "../../apps/server/src/personal.ts";
import type { ActionProposal } from "../../packages/domain/src/index.ts";

const smoke = process.argv.includes("--embedded");
const build = process.env.MYMUSE_BENCH_REVISION;
let databaseUrl: string | undefined;
if (smoke) {
  process.env.MYMUSE_EMBEDDED_DB = "true";
} else {
  assert(build && /^[a-f0-9]{40}$/.test(build));
  const url = new URL(process.env.MYMUSE_RECEIPT_PG ?? "");
  assert(
    url.protocol === "postgresql:" &&
      url.hostname === "127.0.0.1" &&
      url.port === "25489" &&
      url.username === "mymuse_scale_b" &&
      /^\/mymuse_receipts[1-9]\d{2,4}$/.test(url.pathname) &&
      !url.search &&
      !url.hash,
  );
  databaseUrl = url.href;
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const {
      rows: [row],
    } = await client.query(
      "SELECT current_database() AS db,current_user, to_regclass('records') IS NULL AND to_regclass('personal_events') IS NULL AS empty, EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector') AS fixture",
    );
    assert.deepEqual(row, {
      db: url.pathname.slice(1),
      current_user: "mymuse_scale_b",
      empty: true,
      fixture: true,
    });
  } finally {
    await client.end();
  }
}
const sha = async (path: URL) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const source = await sha(new URL(import.meta.url));
const receiptCode = await sha(new URL("../../apps/server/src/goal-receipts.ts", import.meta.url));
let connectorCalls = 0;
const primary = await createStore({ databaseUrl });
const proposal = new ActionService(primary, {
  connected: async () => true,
  execute: async () => {
    connectorCalls++;
    throw Error("External dispatch is forbidden in this benchmark");
  },
});
async function burst(stores: Store[], count: number) {
  const owner = "receipts-" + randomUUID();
  const saved: ActionProposal[] = [];
  for (let i = 0; i < count; i++) {
    const key = "虚拟跟进:" + i;
    const f = await remember(primary, owner, {
      key,
      layer: "goal",
      expected: i,
      value: "核实预约 " + i,
    });
    const a = await proposal.propose(
      owner,
      {
        kind: "email.send",
        data: {
          to: ["test@example.invalid"],
          cc: [],
          bcc: [],
          attachmentIds: [],
          subject: "合成跟进",
          body: "测试回执 " + i,
        },
      },
      undefined,
      undefined,
      undefined,
      "default",
      undefined,
      { key, revision: f.revision },
    );
    const record: ActionProposal = {
      ...a,
      status: "succeeded",
      result: "Saved to local sent mail · test_" + i,
    };
    await primary.put(owner, "actions", record);
    saved.push(record);
  }
  // One duplicate for every four receipts. A duplicate can arrive on the other pool.
  const work = [...saved, ...saved.filter((_, i) => i % 4 === 0).reverse()];
  const started = performance.now();
  const times: number[] = [];
  const results = await Promise.allSettled(
    work.map(async (r, i) => {
      const db = stores[(i + (i >= count ? 1 : 0)) % stores.length];
      try {
        const status = await settleGoal(db, owner, r);
        assert.equal(status, "completed");
      } finally {
        times.push(performance.now() - started);
      }
    }),
  );
  let conflicts = 0,
    backpressure = 0;
  for (const r of results) {
    if (r.status === "fulfilled") continue;
    if (!(r.reason instanceof AppError)) throw r.reason;
    if (r.reason.status === 409) conflicts++;
    else if (r.reason.status === 503) backpressure++;
    else throw r.reason;
  }
  const before = await snapshot(primary, owner);
  const initial = before.facts.filter((f) => f.status === "done").length;
  assert.equal(before.revision, count + initial);
  // Re-enter normal periodic repair twice. No failed first attempt is dropped.
  await repairReceipts(primary);
  await repairReceipts(primary);
  const after = await snapshot(primary, owner);
  assert.equal(after.revision, count * 2);
  assert.equal(after.facts.length, count);
  for (const a of saved) {
    const f = after.facts.find((f) => f.key === a.fulfillment?.key);
    assert(f?.status === "done" && f.evidence === "action:" + a.id);
    assert.equal(
      (await primary.get<ActionProposal>(owner, "actions", a.id))?.settlement,
      "completed",
    );
  }
  await assert.rejects(
    remember(primary, owner, { key: "过时手动写入", value: "旧值", expected: count }),
    { status: 409 },
  );
  return { initial, conflicts, backpressure, times, requests: work.length };
}

let secondary: Store | undefined;
try {
  if (!smoke) secondary = await createStore({ databaseUrl });
  const groups = [];
  for (const stores of secondary ? [[primary], [primary, secondary]] : [[primary]]) {
    for (const size of smoke ? [8] : [8, 32]) {
      const times: number[] = [];
      const waves = smoke ? 1 : 4;
      let initial = 0,
        conflicts = 0,
        backpressure = 0,
        requests = 0;
      for (let n = 0; n < waves; n++) {
        const q = await burst(stores, size);
        times.push(...q.times);
        initial += q.initial;
        conflicts += q.conflicts;
        backpressure += q.backpressure;
        requests += q.requests;
      }
      assert.equal(times.length, requests);
      times.sort((a, b) => a - b);
      const goals = size * waves;
      groups.push({
        pools: stores.length,
        size,
        waves,
        goals,
        requests,
        initial,
        conflicts,
        backpressure,
        completedAfterRepair: goals,
        duplicates: 0,
        staleInputsRejected: waves,
        p95Ms: Math.round(times[Math.ceil(0.95 * times.length) - 1] * 100) / 100,
      });
    }
  }
  assert.equal(connectorCalls, 0);
  console.log(
    JSON.stringify({
      kind: "synthetic-receipts-v1",
      storage: smoke ? "embedded" : "isolated-postgres",
      source,
      receiptCode,
      build,
      groups,
      connectorCalls,
    }),
  );
} finally {
  await secondary?.close();
  await primary.close();
}
