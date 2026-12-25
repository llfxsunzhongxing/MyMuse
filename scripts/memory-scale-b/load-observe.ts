import { strict as assert } from "node:assert";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { ActionService } from "../../apps/server/src/actions.ts";
import type { Store } from "../../apps/server/src/db.ts";
import { snapshot } from "../../apps/server/src/personal.ts";
import { type RetrievalRow, retrieve } from "../../apps/server/src/retrieval.ts";

// Database-wide on a dedicated test database, not the whole cluster. PostgreSQL
// can publish cumulative table statistics about a second late.
type Reading = {
  hits: string;
  reads: string;
  inserted: string;
  updated: string;
  deleted: string;
  db_bytes: string;
  deadlocks: string;
  blocked: string;
  reset: string | null;
};
export async function databaseSample(db: Store, pg: boolean) {
  if (!pg) return null;
  const {
    rows: [stats],
  } = await db.query<Reading>(`
    SELECT blks_hit AS hits, blks_read AS reads, deadlocks,
      stats_reset::text AS reset, pg_database_size(current_database()) AS db_bytes,
      (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock') AS blocked, counts.*
    FROM pg_stat_database CROSS JOIN (
      SELECT coalesce(sum(n_tup_ins),0) inserted, coalesce(sum(n_tup_upd),0) updated,
             coalesce(sum(n_tup_del),0) deleted FROM pg_stat_user_tables
    ) counts WHERE datname=current_database()`);
  assert(stats);
  return stats;
}

export function databaseDelta(
  before: Reading | null,
  after: Reading | null,
  writes: number,
  samples: number[],
) {
  if (!before || !after) return null;
  assert.equal(before.reset, after.reset, "statistics reset during the measurement");
  const delta = (k: keyof Reading) => Number(after[k]) - Number(before[k]);
  const hits = delta("hits"),
    reads = delta("reads");
  const inserts = delta("inserted"),
    updates = delta("updated"),
    deletes = delta("deleted");
  assert([inserts, updates, deletes, hits, reads].every((v) => Number.isSafeInteger(v) && v >= 0));
  return {
    hits,
    reads,
    hitRate: hits + reads ? hits / (hits + reads) : null,
    inserts,
    updates,
    deletes,
    tuplesPerAcceptedWrite: writes ? (inserts + updates + deletes) / writes : null,
    bytesDelta: delta("db_bytes"),
    deadlocks: delta("deadlocks"),
    lockSamples: samples.length,
    samplesWithWait: samples.filter((x) => x > 0).length,
    maxConcurrentLockWaiters: Math.max(0, ...samples),
  };
}

export async function checkSpace(file: string) {
  const data = await statfs(dirname(file));
  const gib = (data.bavail * data.bsize) / 2 ** 30;
  if (gib < 16) throw Error("Paused before the 15 GiB storage reserve");
  return Math.round(gib * 1000) / 1000;
}

type Scope = { owner: string; agentId: string };
export const tenantId = (tenant: number) => "隔离标记" + String(tenant).padStart(3, "0");
export const sharedTask = "concurrent-task";
export type HotTask = {
  id: string;
  revision: number;
  change: string;
  agentId: string;
  status: string;
};

// Per-level scope check outside the throughput window. Both tenants have the
// same names, business ids and task ids. Agents of the same owner share a
// proposal key on the negative probe. The only connector is this receipt map.
export async function verifyScopeActions(
  db: Store,
  scopes: Scope[],
  cell: string,
  source: (
    db: Store,
    owner: string,
    agent: string,
  ) => Promise<{ rows: RetrievalRow[]; revision: number }>,
) {
  const receipts = new Set<string>();
  let denied = 0;
  for (const [index, { owner, agentId }] of scopes.entries()) {
    const key = "事实:multiTenant:0";
    const query = "核对编号 MU-2026-10000";
    const taskId = "dispatch-" + agentId;
    await db.put(owner, "tasks", { id: taskId, agentId, status: "running" });
    const refresh = async () => (await source(db, owner, agentId)).rows;
    const answer = await retrieve({
      owner,
      agentId,
      query,
      mode: "lexical",
      rows: await refresh(),
      recheck: refresh,
    });
    assert.equal(answer.results.length, 1);
    const evidence = answer.results[0];
    assert(!answer.actionsPaused && evidence.factKey === key);
    const marker = tenantId(index);
    assert.ok(evidence.text.includes(marker));
    const state = await snapshot(db, owner, agentId);
    const canonical = state.facts.find((f) => f.key === key);
    assert.ok(
      canonical &&
        canonical.revision === evidence.revision &&
        evidence.text.includes(canonical.value),
    );
    const body = evidence.text;
    const subject = "scope-" + cell;
    const destination = "agent" + index + "@example.invalid";
    const receiptKey = [owner, agentId, subject].join("|");
    const service = new ActionService(db, {
      connected: async () => true,
      execute: async (who, input, _account, _etag, guard) => {
        assert(guard);
        await guard();
        assert.equal(who, owner);
        if (input.kind !== "email.send") throw Error("Wrong simulated tool");
        assert.deepEqual(input.data.to, [destination]);
        assert.equal(input.data.subject, subject);
        assert.equal(input.data.body, key + " " + canonical.value);
        assert(!receipts.has(receiptKey));
        receipts.add(receiptKey);
        return "local receipt";
      },
    });
    const input = { kind: "email.send", data: { to: [destination], subject, body } };
    const idem = agentId + "-" + cell;
    const propose = () =>
      service.propose(owner, input, idem, taskId, undefined, agentId, state.stamp);
    const first = await propose();
    await assert.rejects(
      service.propose(
        owner,
        input,
        idem,
        taskId,
        undefined,
        agentId === "default" ? "work" : "default",
      ),
      { status: 409 },
    );
    denied++;
    const approved = await service.decide(owner, first.id, first.hash, "approve");
    assert.equal(approved.status, "succeeded");
    const retry = await propose();
    assert.equal(retry.id, first.id);
    assert.equal(
      (await service.decide(owner, retry.id, retry.hash, "approve")).status,
      "succeeded",
    );
    assert(receipts.has(receiptKey));
  }
  assert.equal(receipts.size, scopes.length);
  return {
    dispatches: receipts.size,
    scopeChangesRejected: denied,
    retries: scopes.length,
    duplicates: 0,
  };
}
