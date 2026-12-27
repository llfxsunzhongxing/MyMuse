import { createHash, randomUUID } from "node:crypto";
import { addressKeys, addressPolicy, retiredMailboxPolicy } from "./address-policy.ts";
import type { Store } from "./db.ts";
import type { Fact } from "./personal.ts";
import { boundedMode, indexTerms, pgLabel } from "./pg-bounded.ts";

export const CHUNK_VERSION = 1;
export const MAX_CASCADE = 5000;
export const DEFAULT_MODEL_FINGERPRINT = "bge-small-zh-v1.5-quantized-256-v1";

export function modelFingerprint(value = process.env.MYMUSE_VECTOR_MODEL_FINGERPRINT) {
  return value?.trim() || DEFAULT_MODEL_FINGERPRINT;
}

export type FactData = {
  key: string;
  businessId?: string;
  value: string;
  source?: string;
  layer?: string;
  status?: string;
  from?: string;
  until?: string;
  due?: string;
  nextStep?: string;
  suspends?: string[];
  depends?: { key: string; revision: number }[];
  known?: string;
  revision?: number;
};

export type ProjectionRow = {
  owner: string;
  agent_id: string;
  fact_key: string;
  revision: number;
  status: string;
  layer: string;
  valid_from: Date | string;
  valid_until: Date | string | null;
  known_at: Date | string;
  source: string;
  stale: boolean;
  usable: boolean;
  blocked_by: string[];
  content_hash: string;
  next_boundary: Date | string | null;
  projected_at: Date | string;
};

export type OutboxEvent = {
  event_id: string | number;
  owner: string;
  agent_id: string;
  revision: number;
  fact_key: string;
  operation: string;
  dedupe_key: string;
  attempts: number;
  next_attempt_at: Date | string;
  lease_until: Date | string | null;
  lease_token: string | null;
  last_error: string | null;
  created_at: Date | string;
  processed_at: Date | string | null;
};

type VisibleEvent = {
  revision: number;
  data: FactData;
  known_at: Date | string;
  valid_from: Date | string;
  valid_until: Date | string | null;
};

function iso(value: Date | string | null | undefined) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function retrievalText(fact: Pick<FactData, "key" | "value" | "nextStep" | "due">) {
  return (
    fact.key +
    " = " +
    fact.value +
    (fact.nextStep ? "；下一步 " + fact.nextStep : "") +
    (fact.due ? "；截止 " + fact.due : "")
  );
}

export function contentHash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Mirrors services/agent_core/app/vector_pages.py::_parts: 192 code points, stride 160.
export function chunkText(text: string) {
  const points = Array.from(text);
  const chunks: string[] = [];
  for (let start = 0; start < points.length; start += 160) {
    chunks.push(points.slice(start, start + 192).join(""));
    if (start + 192 >= points.length) break;
  }
  return chunks;
}

async function dbNow(db: Store) {
  const { rows } = await db.query<{ at: string }>(
    `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
  );
  return rows[0].at;
}

async function getProjection(db: Store, owner: string, agentId: string, key: string) {
  const { rows } = await db.query<ProjectionRow>(
    "SELECT * FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND fact_key=$3",
    [owner, agentId, key],
  );
  return rows[0] ?? null;
}

// One consistent read for the event, previous row, edges and next time
// boundary. Determine isolation in both directions, from the database.
// Even a plain replacement can affect a child or be suspended by another key.
async function projectionInputs(
  tx: Store,
  owner: string,
  agentId: string,
  key: string,
  at: string,
) {
  const { rows } = await tx.query<{
    previous: ProjectionRow | null;
    event: VisibleEvent | null;
    next: string | null;
    suspended: string[];
    linked: boolean;
  }>(
    `
    SELECT
      (SELECT to_jsonb(p) FROM memory_projection p
       WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=$3) AS previous,
      (SELECT to_jsonb(f) FROM (
         SELECT revision,data,known_at,lower(valid_time) AS valid_from,upper(valid_time) AS valid_until
         FROM personal_events
         WHERE owner=$1 AND agent_id=$2 AND fact_key=$3 AND valid_time @> $4::timestamptz
         ORDER BY revision DESC LIMIT 1
      ) f) AS event,
      (SELECT to_char(least(
         min(lower(valid_time)) FILTER (WHERE lower(valid_time)>$4::timestamptz),
         min(upper(valid_time)) FILTER (WHERE upper(valid_time)>$4::timestamptz)
       ) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       FROM personal_events WHERE owner=$1 AND agent_id=$2 AND fact_key=$3) AS next,
      ARRAY(SELECT downstream_key FROM memory_dependencies
            WHERE owner=$1 AND agent_id=$2 AND relation='suspends' AND upstream_key=$3) AS suspended,
      (EXISTS(SELECT 1 FROM memory_dependencies WHERE owner=$1 AND agent_id=$2 AND downstream_key=$3)
       OR EXISTS(SELECT 1 FROM memory_dependencies
                 WHERE owner=$1 AND agent_id=$2 AND relation='depends' AND upstream_key=$3)) AS linked`,
    [owner, agentId, key, at],
  );
  return rows[0];
}

async function eventByRevision(db: Store, owner: string, agentId: string, revision: number) {
  const { rows } = await db.query<{ data: FactData }>(
    "SELECT data FROM personal_events WHERE owner=$1 AND agent_id=$2 AND revision=$3",
    [owner, agentId, revision],
  );
  return rows[0]?.data ?? null;
}

async function scopeBoundaries(db: Store, owner: string, agentId: string, at: string) {
  const { rows } = await db.query<{ fact_key: string; next: string | null }>(
    `SELECT fact_key,to_char(min(edge) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS next
 FROM (
   SELECT fact_key,lower(valid_time) AS edge FROM personal_events
   WHERE owner=$1 AND agent_id=$2
   UNION ALL
   SELECT fact_key,upper(valid_time) FROM personal_events
   WHERE owner=$1 AND agent_id=$2
 ) edges WHERE edge > $3::timestamptz GROUP BY fact_key`,
    [owner, agentId, at],
  );
  return new Map(rows.map((row) => [row.fact_key, row.next]));
}

export async function loadRetiredPolicy(db: Store, owner: string, agentId: string, at: string) {
  const { rows: active } = await db.query<{
    fact_key: string;
    status: string;
    usable: boolean;
    value: string;
  }>(
    `SELECT p.fact_key,p.status,p.usable,e.data->>'value' AS value
 FROM memory_projection p
 JOIN personal_events e
   ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.revision=p.revision
 WHERE p.owner=$1 AND p.agent_id=$2
   AND (p.fact_key=ANY($3::text[]) OR p.fact_key ~ '(邮箱|邮件地址)$')`,
    [owner, agentId, addressKeys],
  );
  const { rows: addresses } = await db.query<{ value: string }>(
    `SELECT DISTINCT data->>'value' AS value FROM personal_events
 WHERE owner=$1 AND agent_id=$2 AND fact_key=ANY($3::text[])
   AND lower(valid_time)<=$4::timestamptz AND data->>'status'='active'`,
    [owner, agentId, addressKeys, at],
  );
  const { rows: mailboxes } = await db.query<{ value: string }>(
    `SELECT DISTINCT data->>'value' AS value FROM personal_events
 WHERE owner=$1 AND agent_id=$2 AND fact_key ~ '(邮箱|邮件地址)$'
   AND lower(valid_time)<=$3::timestamptz AND data->>'status'='active'
   AND data->>'value' LIKE '%@%'`,
    [owner, agentId, at],
  );
  const facts = active.map(
    (row) =>
      ({
        key: row.fact_key,
        value: row.value ?? "",
        status: row.status,
        blocked: row.usable ? [] : ["blocked"],
      }) as unknown as Fact,
  );
  const retiredAddress = addressPolicy(
    addresses.map((row) => row.value),
    facts,
  );
  const retiredMailbox = retiredMailboxPolicy(
    mailboxes.map((row) => row.value),
    facts,
  );
  return (text: string) => retiredAddress(text) || retiredMailbox(text);
}

async function computeBlocked(
  db: Store,
  owner: string,
  agentId: string,
  row: ProjectionRow,
  retired: (text: string) => boolean,
  cache: Map<string, ProjectionRow | null>,
) {
  // Only derived layers can go stale through a retired contact.
  // Always check dependencies and suspensions, regardless of layer.
  let stale = false;
  if (row.layer === "goal" || row.layer === "conclusion") {
    const data = await eventByRevision(db, owner, agentId, row.revision);
    stale = retired(data?.value ?? "") || retired(data?.nextStep ?? "");
  }
  const blockers = new Set<string>();
  const { rows: deps } = await db.query<{ upstream_key: string; upstream_revision: number }>(
    `SELECT upstream_key,upstream_revision FROM memory_dependencies
 WHERE owner=$1 AND agent_id=$2 AND relation='depends' AND downstream_key=$3`,
    [owner, agentId, row.fact_key],
  );
  for (const dep of deps) {
    let upstream = cache.get(dep.upstream_key);
    if (upstream === undefined) {
      upstream = await getProjection(db, owner, agentId, dep.upstream_key);
      cache.set(dep.upstream_key, upstream);
    }
    if (!upstream || upstream.revision !== dep.upstream_revision || !upstream.usable)
      blockers.add(dep.upstream_key);
  }
  const { rows: sources } = await db.query<{ upstream_key: string }>(
    `SELECT upstream_key FROM memory_dependencies
 WHERE owner=$1 AND agent_id=$2 AND relation='suspends' AND downstream_key=$3`,
    [owner, agentId, row.fact_key],
  );
  for (const source of sources) {
    let rowSource = cache.get(source.upstream_key);
    if (rowSource === undefined) {
      rowSource = await getProjection(db, owner, agentId, source.upstream_key);
      cache.set(source.upstream_key, rowSource);
    }
    if (rowSource && rowSource.status === "active" && !rowSource.stale)
      blockers.add(source.upstream_key);
  }
  const blocked = stale ? ["地址已变更", ...blockers] : [...blockers];
  const unique = [...new Set(blocked)];
  return { stale, blocked_by: unique, usable: row.status === "active" && unique.length === 0 };
}

async function updateBlocked(
  db: Store,
  row: ProjectionRow,
  state: { stale: boolean; blocked_by: string[]; usable: boolean },
) {
  const { rows } = await db.query<ProjectionRow>(
    `UPDATE memory_projection
 SET stale=$4,usable=$5,blocked_by=$6::text[],projected_at=now()
 WHERE owner=$1 AND agent_id=$2 AND fact_key=$3
 RETURNING *`,
    [row.owner, row.agent_id, row.fact_key, state.stale, state.usable, state.blocked_by],
  );
  return rows[0];
}

type KeyChange = {
  fact_key: string;
  previous: ProjectionRow | null;
  current: ProjectionRow | null;
  deleted: boolean;
};

async function projectKeyBase(
  tx: Store,
  owner: string,
  agentId: string,
  key: string,
  at: string,
): Promise<{ change: KeyChange; oldSuspendedTargets: string[]; settled: boolean }> {
  const { previous, event, next, suspended, linked } = await projectionInputs(
    tx,
    owner,
    agentId,
    key,
    at,
  );
  if (!event) {
    await tx.query(
      `DELETE FROM memory_dependencies
 WHERE owner=$1 AND agent_id=$2
   AND ((relation='depends' AND downstream_key=$3)
     OR (relation='suspends' AND upstream_key=$3))`,
      [owner, agentId, key],
    );
    await tx.query("DELETE FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND fact_key=$3", [
      owner,
      agentId,
      key,
    ]);
    return {
      change: { fact_key: key, previous, current: null, deleted: true },
      oldSuspendedTargets: suspended,
      settled: false,
    };
  }
  const data = event.data;
  const status = data.status ?? "active";
  const layer = data.layer ?? "fact";
  const source = data.source ?? "";
  const text = retrievalText({ key, value: data.value, nextStep: data.nextStep, due: data.due });
  const hash = contentHash(text);
  const { rows } = await tx.query<ProjectionRow>(
    `INSERT INTO memory_projection(
 owner,agent_id,fact_key,revision,status,layer,valid_from,valid_until,known_at,source,
 stale,usable,blocked_by,content_hash,next_boundary,projected_at)
 VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10,
 false,$11,'{}',$12,$13::timestamptz,now())
 ON CONFLICT(owner,agent_id,fact_key) DO UPDATE SET
 revision=EXCLUDED.revision,status=EXCLUDED.status,layer=EXCLUDED.layer,
 valid_from=EXCLUDED.valid_from,valid_until=EXCLUDED.valid_until,known_at=EXCLUDED.known_at,
 source=EXCLUDED.source,content_hash=EXCLUDED.content_hash,next_boundary=EXCLUDED.next_boundary,
 projected_at=now()
 RETURNING *`,
    [
      owner,
      agentId,
      key,
      event.revision,
      status,
      layer,
      iso(event.valid_from),
      iso(event.valid_until),
      iso(data.known ?? event.known_at),
      source,
      status === "active",
      hash,
      next,
    ],
  );
  const current = rows[0];
  if (!linked && !suspended.length && !data.depends?.length && !data.suspends?.length) {
    // The upsert preserves old blockers until a graph traversal recomputes
    // them. Never bypass it for stale, quarantined or newly reactivated
    // projections. Contact changes can still affect unlinked text.
    const settled =
      layer === "fact" &&
      !addressKeys.includes(key) &&
      !/(邮箱|邮件地址)$/.test(key) &&
      !current.stale &&
      !current.blocked_by.length &&
      current.usable === (status === "active");
    return {
      change: { fact_key: key, previous, current, deleted: false },
      oldSuspendedTargets: suspended,
      settled,
    };
  }
  await tx.query(
    `UPDATE memory_dependencies SET downstream_revision=$4
 WHERE owner=$1 AND agent_id=$2 AND relation='suspends' AND downstream_key=$3`,
    [owner, agentId, key, event.revision],
  );
  await tx.query(
    `DELETE FROM memory_dependencies
 WHERE owner=$1 AND agent_id=$2
   AND ((relation='depends' AND downstream_key=$3)
     OR (relation='suspends' AND upstream_key=$3))`,
    [owner, agentId, key],
  );
  const refs = new Map<string, number>();
  for (const dep of data.depends ?? []) refs.set(dep.key, dep.revision);
  for (const [upstream, revision] of refs)
    await tx.query(
      `INSERT INTO memory_dependencies(
 owner,agent_id,relation,upstream_key,upstream_revision,downstream_key,downstream_revision)
 VALUES($1,$2,'depends',$3,$4,$5,$6)
 ON CONFLICT(owner,agent_id,relation,upstream_key,downstream_key) DO UPDATE SET
 upstream_revision=EXCLUDED.upstream_revision,downstream_revision=EXCLUDED.downstream_revision`,
      [owner, agentId, upstream, revision, key, event.revision],
    );
  for (const target of new Set(data.suspends ?? [])) {
    const targetRow = await getProjection(tx, owner, agentId, target);
    await tx.query(
      `INSERT INTO memory_dependencies(
 owner,agent_id,relation,upstream_key,upstream_revision,downstream_key,downstream_revision)
 VALUES($1,$2,'suspends',$3,$4,$5,$6)
 ON CONFLICT(owner,agent_id,relation,upstream_key,downstream_key) DO UPDATE SET
 upstream_revision=EXCLUDED.upstream_revision,downstream_revision=EXCLUDED.downstream_revision`,
      [owner, agentId, key, event.revision, target, targetRow?.revision ?? 0],
    );
  }
  return {
    change: { fact_key: key, previous, current, deleted: false },
    oldSuspendedTargets: suspended,
    settled: false,
  };
}

// This marker cannot collide with a user fact key. Large graphs are
// invalidated in the writer's transaction with a set operation. Only a
// leased replay can recertify a row. UNION terminates even on a bad cycle.
const awaitingCheck = "#pending-recheck";
class CascadeOverflow extends Error {}
async function quarantineGraph(
  tx: Store,
  owner: string,
  agent: string,
  seeds: string[],
  revision: number,
) {
  await tx.query(
    `WITH RECURSIVE affected(key) AS (
    SELECT unnest($3::text[])
    UNION
    SELECT d.downstream_key FROM memory_dependencies d JOIN affected a ON a.key=d.upstream_key
      WHERE d.owner=$1 AND d.agent_id=$2
  ), changed AS (
    UPDATE memory_projection p SET usable=false,blocked_by=ARRAY[$5]::text[],projected_at=now()
    WHERE owner=$1 AND agent_id=$2 AND
      (fact_key IN (SELECT key FROM affected) OR
        (layer IN ('goal','conclusion') AND EXISTS
          (SELECT 1 FROM affected WHERE key=ANY($6::text[]) OR key ~ '(邮箱|邮件地址)$')))
    RETURNING fact_key,revision
  )
  INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
    SELECT $1,$2,$4,fact_key,'recheck',$7||fact_key FROM changed
    ORDER BY (fact_key=ANY($6::text[]) OR fact_key ~ '(邮箱|邮件地址)$') DESC,revision`,
    [owner, agent, seeds, revision, awaitingCheck, addressKeys, "repair:" + randomUUID() + ":"],
  );
}

// Use the current projection, never an event's historic version. The
// projection lock serializes repair with a replacement of this key.
async function recheckRow(tx: Store, event: OutboxEvent) {
  const { owner, agent_id: agent, fact_key: key } = event;
  const {
    rows: [row],
  } = await tx.query<ProjectionRow>(
    "SELECT * FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND fact_key=$3 FOR UPDATE",
    [owner, agent, key],
  );
  if (!row) return;
  const retired =
    row.layer === "goal" || row.layer === "conclusion"
      ? await loadRetiredPolicy(tx, owner, agent, await dbNow(tx))
      : () => false;
  const state = await computeBlocked(tx, owner, agent, row, retired, new Map());
  await updateBlocked(tx, row, state);
  if (row.usable === state.usable && row.stale === state.stale) return;
  // A concurrent worker may have evaluated a child before its parent.
  // Revisit already-processed children only after an actual state change.
  const contact = addressKeys.includes(key) || /(邮箱|邮件地址)$/.test(key);
  await tx.query(
    `INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
    SELECT p.owner,p.agent_id,$4,p.fact_key,'recheck',$5||p.fact_key
    FROM memory_projection p WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key<>$3
      AND (p.fact_key IN (SELECT downstream_key FROM memory_dependencies
             WHERE owner=$1 AND agent_id=$2 AND upstream_key=$3
               AND (relation='suspends' OR upstream_revision=$7))
           OR ($6::boolean AND p.layer IN ('goal','conclusion')))
      AND NOT EXISTS(SELECT 1 FROM memory_outbox o
           WHERE o.owner=$1 AND o.agent_id=$2 AND o.fact_key=p.fact_key
             AND o.operation='recheck' AND o.processed_at IS NULL AND o.lease_token IS NULL)
    ON CONFLICT(owner,agent_id,dedupe_key) DO NOTHING`,
    [owner, agent, key, event.revision, "follow:" + event.event_id + ":", contact, row.revision],
  );
}

async function cascadeBlocked(
  tx: Store,
  owner: string,
  agentId: string,
  seeds: string[],
  retired: (text: string) => boolean,
) {
  const cache = new Map<string, ProjectionRow | null>();
  const queue = [...new Set(seeds)];
  const changed = new Map<string, KeyChange>();
  let visits = 0;
  while (queue.length) {
    if (queue.length > MAX_CASCADE || ++visits > MAX_CASCADE * 4) throw new CascadeOverflow();
    const key = queue.shift() as string;
    let row = cache.get(key);
    if (row === undefined) {
      row = await getProjection(tx, owner, agentId, key);
      cache.set(key, row);
    }
    if (!row || row.blocked_by.includes(awaitingCheck)) continue;
    const state = await computeBlocked(tx, owner, agentId, row, retired, cache);
    if (
      row.stale === state.stale &&
      row.usable === state.usable &&
      row.blocked_by.length === state.blocked_by.length &&
      row.blocked_by.every((value, index) => value === state.blocked_by[index])
    )
      continue;
    const updated = await updateBlocked(tx, row, state);
    cache.set(key, updated);
    const existing = changed.get(key);
    changed.set(key, {
      fact_key: key,
      previous: existing?.previous ?? row,
      current: updated,
      deleted: false,
    });
    const { rows: children } = await tx.query<{ downstream_key: string }>(
      `SELECT downstream_key FROM memory_dependencies
 WHERE owner=$1 AND agent_id=$2 AND upstream_key=$3`,
      [owner, agentId, key],
    );
    for (const child of children) queue.push(child.downstream_key);
  }
  return changed;
}

function operationFor(previous: ProjectionRow | null, current: ProjectionRow | null) {
  if (!current) return previous ? "delete" : "metadata";
  if (!previous) return current.status === "retracted" ? "retract" : "upsert";
  if (current.status === "retracted") return "retract";
  if (previous.content_hash === current.content_hash && previous.status === current.status)
    return "metadata";
  if (previous.content_hash === current.content_hash) return "status";
  return "upsert";
}

async function enqueueOutbox(
  tx: Store,
  owner: string,
  agentId: string,
  event: {
    revision: number;
    fact_key: string;
    operation: string;
    dedupe_key: string;
    next_attempt_at?: string | null;
  },
) {
  await tx.query(
    `INSERT INTO memory_outbox(
 owner,agent_id,revision,fact_key,operation,dedupe_key,next_attempt_at)
 VALUES($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz,now()))
 ON CONFLICT(owner,agent_id,dedupe_key) DO NOTHING`,
    [
      owner,
      agentId,
      event.revision,
      event.fact_key,
      event.operation,
      event.dedupe_key,
      event.next_attempt_at ?? null,
    ],
  );
}

async function ensureIndexState(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const { rows } = await db.query<{ at: string }>(
    `WITH initialized AS (INSERT INTO memory_index_state(
 owner,agent_id,model_fingerprint,chunk_version,generation,consumed_through_revision)
 SELECT $1,$2,$3,$4,$5,0
 -- The event projection never retires a v1 state. A consumer can hold a
 -- non-key UPDATE here while a writer appends the next event. Probing a
 -- visible row under MVCC avoids waiting on that UPDATE in the unique
 -- check. Still arbitrate concurrent first inserts, and always check the
 -- unique index for generations subject to retirement (v2).
 WHERE $4::integer <> 1 OR NOT EXISTS (
   SELECT 1 FROM memory_index_state
   WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND chunk_version=$4 AND generation=$5
 )
 ON CONFLICT(owner,agent_id,model_fingerprint,chunk_version,generation) DO NOTHING)
 -- An ordered writer may have waited for a scope lock after BEGIN. Its
 -- newly read effective time must not be treated as a scheduled change.
 SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
    [
      owner,
      agentId,
      options?.modelFingerprint ?? modelFingerprint(),
      options?.chunkVersion ?? CHUNK_VERSION,
      options?.generation ?? 1,
    ],
  );
  return rows[0].at;
}

async function refreshKeys(
  tx: Store,
  owner: string,
  agentId: string,
  keys: string[],
  at: string,
  revision: number,
  options?: { operation?: string; emitPrimary?: boolean },
) {
  const primary = new Set(keys);
  const oldTargets = new Set<string>();
  const changes = new Map<string, KeyChange>();
  let isolated = false;
  for (const key of primary) {
    const { change, oldSuspendedTargets, settled } = await projectKeyBase(
      tx,
      owner,
      agentId,
      key,
      at,
    );
    // A later key in a batch may create a relation to an earlier one.
    isolated = primary.size === 1 && settled;
    changes.set(key, change);
    for (const target of oldSuspendedTargets) oldTargets.add(target);
  }
  if (!isolated) {
    // A replacement may leave the parent usable while changing its revision.
    // Re-evaluate direct dependents and newly suspended targets in either case.
    const children = await tx.query<{ downstream_key: string }>(
      `
    SELECT downstream_key FROM memory_dependencies
    WHERE owner=$1 AND agent_id=$2 AND upstream_key=ANY($3::text[])`,
      [owner, agentId, [...primary]],
    );
    const seeds = [
      ...new Set([...primary, ...oldTargets, ...children.rows.map((r) => r.downstream_key)]),
    ];
    try {
      // Address/mailbox usability must be known before computing retired predicates.
      let checkedText = false;
      const preliminary = await cascadeBlocked(tx, owner, agentId, seeds, () => {
        // Observe visits, not only changes. A seemingly unchanged descendant
        // may still use a retired contact.
        checkedText = true;
        return false;
      });
      for (const [key, change] of preliminary) {
        if (!changes.has(key)) changes.set(key, change);
      }
      const changedContact = [...seeds, ...preliminary.keys()].some(
        (key) => addressKeys.includes(key) || /(邮箱|邮件地址)$/.test(key),
      );
      // If the traversal never consulted a contact, another pass is identical.
      // Changed contacts still force us to check unlinked goals and conclusions.
      if (checkedText || changedContact) {
        const retired = await loadRetiredPolicy(tx, owner, agentId, at);
        if (changedContact) {
          let cursor = "";
          for (;;) {
            const page = await tx.query<{
              fact_key: string;
              stale: boolean;
              value: string;
              step: string | null;
            }>(
              `
        SELECT p.fact_key,p.stale,e.data->>'value' AS value,e.data->>'nextStep' AS step
        FROM memory_projection p JOIN personal_events e USING(owner,agent_id,fact_key,revision)
        WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key>$3 AND p.layer IN ('goal','conclusion')
        ORDER BY p.fact_key LIMIT 512`,
              [owner, agentId, cursor],
            );
            for (const row of page.rows) {
              if (row.stale !== (retired(row.value) || retired(row.step ?? "")))
                seeds.push(row.fact_key);
              cursor = row.fact_key;
            }
            if (page.rows.length < 512) break;
          }
        }
        // The first pass may already have settled an intermediate node.
        // Traversing just the roots again would then stop before a descendant
        // whose retired-contact blocker was temporarily cleared. Revisit every
        // changed key, including deeper descendants, under the real policy.
        seeds.push(...preliminary.keys());
        const final = await cascadeBlocked(tx, owner, agentId, seeds, retired);
        for (const [key, change] of final) {
          changes.set(key, {
            ...change,
            previous: changes.get(key)?.previous ?? change.previous,
          });
        }
      }
    } catch (error) {
      if (!(error instanceof CascadeOverflow)) throw error;
      await quarantineGraph(tx, owner, agentId, seeds, revision);
    }
  }
  for (const [key, change] of changes) {
    if (change.deleted) {
      if (primary.has(key) && options?.operation === "scheduled") {
        await enqueueOutbox(tx, owner, agentId, {
          revision,
          fact_key: key,
          operation: "scheduled",
          dedupe_key: `${revision}:${key}:scheduled`,
        });
        continue;
      }
      if (!change.previous) continue;
      const dedupe =
        primary.has(key) && options?.operation === "boundary"
          ? `${revision}:${key}:delete:${at}`
          : `${revision}:${key}:delete`;
      await enqueueOutbox(tx, owner, agentId, {
        revision,
        fact_key: key,
        operation: "delete",
        dedupe_key: dedupe,
      });
      continue;
    }
    if (primary.has(key) && options?.emitPrimary === false) continue;
    const operation = primary.has(key)
      ? (options?.operation ?? operationFor(change.previous, change.current))
      : operationFor(change.previous, change.current);
    const scoped =
      !primary.has(key) &&
      (options?.operation === "boundary" || options?.operation === "scheduled");
    const dedupe = scoped
      ? `${revision}:${key}:${operation}:${at}`
      : `${revision}:${key}:${operation}`;
    await enqueueOutbox(tx, owner, agentId, {
      revision,
      fact_key: key,
      operation,
      dedupe_key: dedupe,
    });
  }
  for (const key of primary) {
    const row = isolated ? changes.get(key)?.current : await getProjection(tx, owner, agentId, key);
    if (!row?.next_boundary) continue;
    const boundary = iso(row.next_boundary) as string;
    if (Date.parse(boundary) <= Date.parse(at)) continue;
    await enqueueOutbox(tx, owner, agentId, {
      revision,
      fact_key: key,
      operation: "boundary",
      dedupe_key: `${revision}:${key}:boundary:${boundary}`,
      next_attempt_at: boundary,
    });
  }
  return changes;
}

// Called inside the erasure transaction after removing all generations,
// projections and queue entries of the selected keys. Old suspension edges
// are still available for recomputing the surviving targets. A removed key
// must never be reintroduced as an outbox tombstone.
export async function refreshErasedKeys(
  tx: Store,
  owner: string,
  agentId: string,
  keys: string[],
  revision: number,
) {
  await refreshKeys(tx, owner, agentId, keys, await dbNow(tx), revision, { emitPrimary: false });
}

export async function applyFactWrite(
  tx: Store,
  owner: string,
  agentId: string,
  input: { key: string; revision: number; from?: string; until?: string },
) {
  const at = await ensureIndexState(tx, owner, agentId);
  const schedule = input.from && Date.parse(input.from) > Date.parse(at) ? input.from : null;
  const changes = await refreshKeys(tx, owner, agentId, [input.key], at, input.revision, {
    operation: schedule ? "scheduled" : undefined,
  });
  if (schedule) {
    await tx.query(
      `UPDATE memory_outbox SET next_attempt_at=$4::timestamptz
 WHERE owner=$1 AND agent_id=$2 AND revision=$3 AND fact_key=$5 AND operation='scheduled'`,
      [owner, agentId, input.revision, schedule, input.key],
    );
  }
  return changes;
}

export async function refreshDueProjections(
  db: Store,
  owner: string,
  agentId: string,
  options?: { at?: string; modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const at = options?.at ?? (await dbNow(db));
  const { rows: due } = await db.query<{ fact_key: string }>(
    `SELECT fact_key FROM memory_projection
 WHERE owner=$1 AND agent_id=$2 AND next_boundary IS NOT NULL AND next_boundary <= $3::timestamptz
 ORDER BY fact_key`,
    [owner, agentId, at],
  );
  if (!due.length) return { refreshed: 0, changed: 0 };
  const { rows: maxRows } = await db.query<{ revision: number }>(
    "SELECT coalesce(max(revision),0) AS revision FROM personal_events WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  const revision = maxRows[0].revision;
  const changes = await db.transaction(async (tx) => {
    await ensureIndexState(tx, owner, agentId, options);
    return refreshKeys(
      tx,
      owner,
      agentId,
      due.map((row) => row.fact_key),
      at,
      revision,
      { operation: "boundary" },
    );
  });
  return { refreshed: due.length, changed: changes.size };
}

export async function rebuildProjection(
  db: Store,
  owner: string,
  agentId: string,
  options?: {
    at?: string;
    modelFingerprint?: string;
    chunkVersion?: number;
    generation?: number;
  },
) {
  const at = options?.at ?? (await dbNow(db));
  const { snapshot } = await import("./personal.ts");
  return db.transaction(async (tx) => {
    const state = await snapshot(tx, owner, agentId, at);
    const { rows: existingRows } = await tx.query<ProjectionRow>(
      "SELECT * FROM memory_projection WHERE owner=$1 AND agent_id=$2",
      [owner, agentId],
    );
    const existing = new Map(existingRows.map((row) => [row.fact_key, row]));
    const boundaries = await scopeBoundaries(tx, owner, agentId, at);
    const rows = state.facts.map((fact) => {
      const blocked = fact.blocked ?? [];
      const stale = blocked.includes("地址已变更");
      const usable = fact.status === "active" && blocked.length === 0;
      const text = retrievalText(fact);
      return {
        key: fact.key,
        revision: fact.revision,
        status: fact.status,
        layer: fact.layer,
        from: fact.from,
        until: fact.until ?? null,
        known: fact.known,
        source: fact.source,
        stale,
        usable,
        blocked,
        hash: contentHash(text),
        next: boundaries.get(fact.key) ?? null,
      };
    });
    const byKey = new Map(rows.map((row) => [row.key, row]));
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      await tx.query(
        `INSERT INTO memory_projection(
 owner,agent_id,fact_key,revision,status,layer,valid_from,valid_until,known_at,source,
 stale,usable,blocked_by,content_hash,next_boundary,projected_at)
 SELECT $1,$2,r->>'key',(r->>'revision')::int,r->>'status',r->>'layer',
   (r->>'from')::timestamptz,nullif(r->>'until','')::timestamptz,(r->>'known')::timestamptz,r->>'source',
   (r->>'stale')::boolean,(r->>'usable')::boolean,
   ARRAY(SELECT jsonb_array_elements_text(r->'blocked')),r->>'hash',
   nullif(r->>'next','')::timestamptz,now()
 FROM jsonb_array_elements($3::jsonb) r
 ON CONFLICT(owner,agent_id,fact_key) DO UPDATE SET
   revision=EXCLUDED.revision,status=EXCLUDED.status,layer=EXCLUDED.layer,
   valid_from=EXCLUDED.valid_from,valid_until=EXCLUDED.valid_until,known_at=EXCLUDED.known_at,
   source=EXCLUDED.source,stale=EXCLUDED.stale,usable=EXCLUDED.usable,
   blocked_by=EXCLUDED.blocked_by,content_hash=EXCLUDED.content_hash,
   next_boundary=EXCLUDED.next_boundary,projected_at=now()`,
        [owner, agentId, JSON.stringify(batch)],
      );
    }
    const keys = rows.map((row) => row.key);
    await tx.query(
      "DELETE FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND NOT (fact_key=ANY($3::text[]))",
      [owner, agentId, keys],
    );
    await tx.query("DELETE FROM memory_dependencies WHERE owner=$1 AND agent_id=$2", [
      owner,
      agentId,
    ]);
    const edges: {
      relation: string;
      upstream_key: string;
      upstream_revision: number;
      downstream_key: string;
      downstream_revision: number;
    }[] = [];
    for (const fact of state.facts) {
      for (const dep of fact.depends) {
        edges.push({
          relation: "depends",
          upstream_key: dep.key,
          upstream_revision: dep.revision,
          downstream_key: fact.key,
          downstream_revision: fact.revision,
        });
      }
      for (const target of new Set(fact.suspends ?? [])) {
        edges.push({
          relation: "suspends",
          upstream_key: fact.key,
          upstream_revision: fact.revision,
          downstream_key: target,
          downstream_revision: byKey.get(target)?.revision ?? 0,
        });
      }
    }
    for (let start = 0; start < edges.length; start += 1000) {
      await tx.query(
        `INSERT INTO memory_dependencies(
 owner,agent_id,relation,upstream_key,upstream_revision,downstream_key,downstream_revision)
 SELECT $1,$2,r->>'relation',r->>'upstream_key',(r->>'upstream_revision')::int,
   r->>'downstream_key',(r->>'downstream_revision')::int
 FROM jsonb_array_elements($3::jsonb) r
 ON CONFLICT(owner,agent_id,relation,upstream_key,downstream_key) DO UPDATE SET
   upstream_revision=EXCLUDED.upstream_revision,downstream_revision=EXCLUDED.downstream_revision`,
        [owner, agentId, JSON.stringify(edges.slice(start, start + 1000))],
      );
    }
    const revision = state.revision;
    for (const row of rows) {
      const previous = existing.get(row.key) ?? null;
      if (
        previous &&
        previous.revision === row.revision &&
        previous.status === row.status &&
        previous.usable === row.usable &&
        previous.stale === row.stale &&
        previous.content_hash === row.hash &&
        JSON.stringify([...previous.blocked_by].sort()) === JSON.stringify([...row.blocked].sort())
      )
        continue;
      const current = {
        ...(previous ?? ({} as ProjectionRow)),
        owner,
        agent_id: agentId,
        fact_key: row.key,
        revision: row.revision,
        status: row.status,
        content_hash: row.hash,
        usable: row.usable,
        stale: row.stale,
        blocked_by: row.blocked,
      } as ProjectionRow;
      const operation = operationFor(previous, current);
      await enqueueOutbox(tx, owner, agentId, {
        revision,
        fact_key: row.key,
        operation,
        dedupe_key: `${revision}:${row.key}:${operation}:backfill`,
      });
    }
    for (const [key] of existing) {
      if (byKey.has(key)) continue;
      await enqueueOutbox(tx, owner, agentId, {
        revision,
        fact_key: key,
        operation: "delete",
        dedupe_key: `${revision}:${key}:delete:backfill`,
      });
    }
    for (const row of rows) {
      if (!row.next || Date.parse(row.next) <= Date.parse(at)) continue;
      await enqueueOutbox(tx, owner, agentId, {
        revision,
        fact_key: row.key,
        operation: "boundary",
        dedupe_key: `${revision}:${row.key}:boundary:${row.next}`,
        next_attempt_at: row.next,
      });
    }
    await ensureIndexState(tx, owner, agentId, options);
    return { facts: rows.length, edges: edges.length, revision };
  });
}

function normalizeTime(value: Date | string | null | undefined) {
  return iso(value);
}

export async function reconcileProjection(
  db: Store,
  owner: string,
  agentId: string,
  options?: { at?: string },
) {
  const at = options?.at ?? (await dbNow(db));
  const { snapshot } = await import("./personal.ts");
  const state = await snapshot(db, owner, agentId, at);
  const boundaries = await scopeBoundaries(db, owner, agentId, at);
  const expected = new Map<
    string,
    {
      revision: number;
      status: string;
      layer: string;
      valid_from: string | null;
      valid_until: string | null;
      known_at: string | null;
      source: string;
      stale: boolean;
      usable: boolean;
      blocked_by: string[];
      content_hash: string;
      next_boundary: string | null;
    }
  >();
  for (const fact of state.facts) {
    const blocked = [...new Set(fact.blocked ?? [])].sort();
    expected.set(fact.key, {
      revision: fact.revision,
      status: fact.status,
      layer: fact.layer,
      valid_from: normalizeTime(fact.from),
      valid_until: normalizeTime(fact.until ?? null),
      known_at: normalizeTime(fact.known),
      source: fact.source,
      stale: blocked.includes("地址已变更"),
      usable: fact.status === "active" && blocked.length === 0,
      blocked_by: blocked,
      content_hash: contentHash(retrievalText(fact)),
      next_boundary: boundaries.get(fact.key) ?? null,
    });
  }
  const { rows: actualRows } = await db.query<ProjectionRow>(
    "SELECT * FROM memory_projection WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  const actual = new Map(actualRows.map((row) => [row.fact_key, row]));
  const missing: string[] = [];
  const extra: string[] = [];
  const mismatched: {
    key: string;
    fields: { field: string; expected: unknown; actual: unknown }[];
  }[] = [];
  for (const [key, want] of expected) {
    const got = actual.get(key);
    if (!got) {
      missing.push(key);
      continue;
    }
    const fields: { field: string; expected: unknown; actual: unknown }[] = [];
    if (got.revision !== want.revision)
      fields.push({ field: "revision", expected: want.revision, actual: got.revision });
    if (got.status !== want.status)
      fields.push({ field: "status", expected: want.status, actual: got.status });
    if (got.layer !== want.layer)
      fields.push({ field: "layer", expected: want.layer, actual: got.layer });
    if (normalizeTime(got.valid_from) !== want.valid_from)
      fields.push({
        field: "valid_from",
        expected: want.valid_from,
        actual: normalizeTime(got.valid_from),
      });
    if (normalizeTime(got.valid_until) !== want.valid_until)
      fields.push({
        field: "valid_until",
        expected: want.valid_until,
        actual: normalizeTime(got.valid_until),
      });
    if (normalizeTime(got.known_at) !== want.known_at)
      fields.push({
        field: "known_at",
        expected: want.known_at,
        actual: normalizeTime(got.known_at),
      });
    if (got.source !== want.source)
      fields.push({ field: "source", expected: want.source, actual: got.source });
    if (got.stale !== want.stale)
      fields.push({ field: "stale", expected: want.stale, actual: got.stale });
    if (got.usable !== want.usable)
      fields.push({ field: "usable", expected: want.usable, actual: got.usable });
    const blocked = [...got.blocked_by].sort();
    if (JSON.stringify(blocked) !== JSON.stringify(want.blocked_by))
      fields.push({ field: "blocked_by", expected: want.blocked_by, actual: blocked });
    if (got.content_hash !== want.content_hash)
      fields.push({
        field: "content_hash",
        expected: want.content_hash,
        actual: got.content_hash,
      });
    if (normalizeTime(got.next_boundary) !== want.next_boundary)
      fields.push({
        field: "next_boundary",
        expected: want.next_boundary,
        actual: normalizeTime(got.next_boundary),
      });
    if (fields.length) mismatched.push({ key, fields });
  }
  for (const key of actual.keys()) if (!expected.has(key)) extra.push(key);
  const expectedEdges = new Set<string>();
  for (const fact of state.facts) {
    for (const dep of fact.depends)
      expectedEdges.add(`depends|${dep.key}|${dep.revision}|${fact.key}|${fact.revision}`);
    for (const target of new Set(fact.suspends ?? []))
      expectedEdges.add(
        `suspends|${fact.key}|${fact.revision}|${target}|${actual.get(target)?.revision ?? 0}`,
      );
  }
  const { rows: actualEdgeRows } = await db.query<{
    relation: string;
    upstream_key: string;
    upstream_revision: number;
    downstream_key: string;
    downstream_revision: number;
  }>(
    "SELECT relation,upstream_key,upstream_revision,downstream_key,downstream_revision FROM memory_dependencies WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  const actualEdges = new Set(
    actualEdgeRows.map(
      (edge) =>
        `${edge.relation}|${edge.upstream_key}|${edge.upstream_revision}|${edge.downstream_key}|${edge.downstream_revision}`,
    ),
  );
  const { rows: pendingRows } = await db.query<{ count: string | number }>(
    "SELECT count(*) AS count FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL",
    [owner, agentId],
  );
  return {
    ok:
      missing.length === 0 &&
      extra.length === 0 &&
      mismatched.length === 0 &&
      expectedEdges.size === actualEdges.size &&
      [...expectedEdges].every((edge) => actualEdges.has(edge)),
    checkedAt: at,
    expected: expected.size,
    actual: actual.size,
    missing,
    extra,
    mismatched,
    dependencies: {
      expected: expectedEdges.size,
      actual: actualEdges.size,
      missing: [...expectedEdges].filter((edge) => !actualEdges.has(edge)),
      extra: [...actualEdges].filter((edge) => !expectedEdges.has(edge)),
    },
    outboxPending: Number(pendingRows[0].count),
  };
}

export async function claimOutbox(
  db: Store,
  owner: string,
  agentId: string,
  options?: { leaseMs?: number },
) {
  const leaseMs = Math.max(1000, Math.min(600000, options?.leaseMs ?? 30000));
  const { rows } = await db.query<OutboxEvent>(
    `WITH head AS (
   SELECT min(revision) AS revision FROM memory_outbox
   WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL
     AND NOT (operation IN ('boundary','scheduled') AND attempts=0)
 ), candidate AS (
   SELECT o.event_id FROM memory_outbox o
   WHERE o.owner=$1 AND o.agent_id=$2 AND o.processed_at IS NULL
     AND o.next_attempt_at<=now()
     AND (o.lease_until IS NULL OR o.lease_until<now())
     AND ((SELECT revision FROM head) IS NULL OR o.revision<=(SELECT revision FROM head))
   ORDER BY o.revision,o.event_id
   LIMIT 1
   FOR UPDATE SKIP LOCKED
 )
 UPDATE memory_outbox o
 SET lease_token=$3,lease_until=now()+($4::int * interval '1 millisecond'),attempts=o.attempts+1
 FROM candidate WHERE o.event_id=candidate.event_id
 RETURNING o.*`,
    [owner, agentId, randomUUID(), leaseMs],
  );
  return rows[0] ?? null;
}

export async function advanceWatermark(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  // An outstanding head pins the watermark regardless of the number of
  // older completed jobs. Only consult the last completed job on an empty
  // queue. Compute and advance in one statement, including first use.
  const { rows: updated } = await db.query<{ consumed_through_revision: number }>(
    `INSERT INTO memory_index_state AS current_state(
       owner,agent_id,model_fingerprint,chunk_version,generation,consumed_through_revision)
     VALUES($1,$2,$3,$4,$5,greatest(0,coalesce(
       (SELECT min(revision)-1 FROM memory_outbox
         WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL
           AND NOT (operation IN ('boundary','scheduled') AND attempts=0)),
       (SELECT max(revision) FROM memory_outbox
         WHERE owner=$1 AND agent_id=$2 AND processed_at IS NOT NULL),0)))
     ON CONFLICT(owner,agent_id,model_fingerprint,chunk_version,generation)
     DO UPDATE SET consumed_through_revision=greatest(
       current_state.consumed_through_revision,EXCLUDED.consumed_through_revision),updated_at=now()
     RETURNING consumed_through_revision`,
    [
      owner,
      agentId,
      options?.modelFingerprint ?? modelFingerprint(),
      options?.chunkVersion ?? CHUNK_VERSION,
      options?.generation ?? 1,
    ],
  );
  return updated[0]?.consumed_through_revision ?? 0;
}

async function acknowledgeOutbox(db: Store, event: Pick<OutboxEvent, "event_id" | "lease_token">) {
  const { rows } = await db.query<{ event_id: string | number }>(
    `UPDATE memory_outbox
 SET processed_at=now(),lease_token=NULL,lease_until=NULL,last_error=NULL
 WHERE event_id=$1 AND lease_token=$2 AND processed_at IS NULL AND lease_until>clock_timestamp()
 RETURNING event_id`,
    [event.event_id, event.lease_token],
  );
  return rows.length > 0;
}

export async function completeOutbox(
  db: Store,
  event: Pick<OutboxEvent, "event_id" | "owner" | "agent_id" | "lease_token">,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  if (!(await acknowledgeOutbox(db, event))) return { completed: false as const, watermark: null };
  const watermark = await advanceWatermark(db, event.owner, event.agent_id, options);
  return { completed: true as const, watermark };
}

export async function failOutbox(
  db: Store,
  event: Pick<OutboxEvent, "event_id" | "owner" | "agent_id" | "lease_token" | "attempts">,
  error: unknown,
  options?: { baseDelayMs?: number; maxDelayMs?: number },
) {
  const base = options?.baseDelayMs ?? 1000;
  const max = options?.maxDelayMs ?? 60000;
  const delay = Math.min(max, base * 2 ** Math.max(0, event.attempts - 1));
  const message = error instanceof Error ? error.message : String(error);
  const { rows } = await db.query<{ event_id: string | number }>(
    `UPDATE memory_outbox
 SET lease_token=NULL,lease_until=NULL,last_error=$3,
     next_attempt_at=now()+($4::int * interval '1 millisecond')
 WHERE event_id=$1 AND lease_token=$2 AND processed_at IS NULL
 RETURNING event_id`,
    [event.event_id, event.lease_token, message.slice(0, 1000), delay],
  );
  return { failed: rows.length > 0, retryInMs: delay, error: message };
}

async function handleOutboxEvent(
  db: Store,
  embeddingUrl: string | undefined,
  event: OutboxEvent,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const fingerprint = options?.modelFingerprint ?? modelFingerprint();
  const generation = options?.generation ?? 1;
  if (event.operation === "scheduled" || event.operation === "boundary") {
    const at = await dbNow(db);
    await refreshKeys(db, event.owner, event.agent_id, [event.fact_key], at, event.revision, {
      operation: "boundary",
      emitPrimary: false,
    });
  }
  if (event.operation === "recheck") await recheckRow(db, event);
  const {
    rows: [row],
  } = await db.query<ProjectionRow & { payload: FactData | null }>(
    `SELECT p.*,e.data AS payload FROM memory_projection p
      LEFT JOIN personal_events e USING (owner,agent_id,fact_key,revision)
      WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=$3`,
    [event.owner, event.agent_id, event.fact_key],
  );
  if (!row) {
    await db.query("DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND fact_key=$3", [
      event.owner,
      event.agent_id,
      event.fact_key,
    ]);
    return;
  }
  if (row.blocked_by.includes(awaitingCheck)) return;
  if (!row.usable || row.status !== "active") {
    await db.query("DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND fact_key=$3", [
      event.owner,
      event.agent_id,
      event.fact_key,
    ]);
    return;
  }
  const data = row.payload;
  if (!data) throw Error("Projection source missing");
  const fields = { key: row.fact_key, value: data.value, nextStep: data.nextStep, due: data.due };
  const labelV2 = options?.chunkVersion === 2;
  const text = labelV2 ? pgLabel(fields) : retrievalText(fields);
  const chunks = chunkText(text);
  if (!chunks.length) return;
  const hashes = chunks.map((chunk) => contentHash(chunk));
  // Keep every ordinal (including duplicate chunks) and reuse IDs only
  // within the same scope, key, generation and embedding model. No per-piece
  // round trips or lease handoff between chunks of a single fact.
  await db.query(
    `WITH reusable AS (
       SELECT content_hash,max(index_id) AS index_id FROM memory_chunks
       WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND generation=$4
         AND fact_key=$5 AND content_hash=ANY($7::text[]) AND index_id IS NOT NULL
       GROUP BY content_hash
     )
     INSERT INTO memory_chunks(
       owner,agent_id,model_fingerprint,generation,fact_key,revision,chunk_no,content_hash,index_id)
     SELECT $1,$2,$3,$4,$5,$6,(piece.n-1)::int,piece.hash,coalesce(reusable.index_id,piece.hash)
       FROM unnest($7::text[]) WITH ORDINALITY AS piece(hash,n)
       LEFT JOIN reusable ON reusable.content_hash=piece.hash
     ON CONFLICT(owner,agent_id,model_fingerprint,generation,fact_key,revision,chunk_no) DO NOTHING`,
    [event.owner, event.agent_id, fingerprint, generation, event.fact_key, row.revision, hashes],
  );
  if (embeddingUrl) {
    const { storeEmbeddings } = await import("./pg-memory.ts");
    const terms = labelV2 ? indexTerms(text, data.value, data.businessId) : undefined;
    await storeEmbeddings(
      db,
      event,
      chunks,
      row.revision,
      fingerprint,
      generation,
      embeddingUrl,
      terms,
    );
  }
}

// Local chunking has no external side effect. A claim, its SQL writes and
// its acknowledgement can share a durable commit. Do not batch callbacks,
// embedding I/O or custom lease protocols. A boundary/recheck is handed
// back with a committed lease so its graph locks retain the old ordering.
async function localOutboxBatch(
  db: Store,
  owner: string,
  agentId: string,
  remaining: number,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  return db.transaction(async (tx) => {
    let processed = 0;
    let empty = false;
    let leased: OutboxEvent | null = null;
    let failure: string | null = null;
    const started = performance.now();
    // Don't delay visibility waiting for a batch to fill. Respect the
    // ordered head, including leases and retry times, on every claim.
    while (processed < Math.min(4, remaining)) {
      if (processed && performance.now() - started >= 40) break;
      const event = await claimOutbox(tx, owner, agentId);
      if (!event) {
        empty = true;
        break;
      }
      if (event.operation !== "upsert" && event.operation !== "metadata") {
        leased = event;
        break;
      }
      await tx.query("SAVEPOINT local_chunk");
      try {
        await handleOutboxEvent(tx, undefined, event, options);
        if (!(await acknowledgeOutbox(tx, event))) throw Error("Lost lease");
      } catch (error) {
        // Keep the claim and retry count, never partially publish chunks.
        // A broken connection rolls back the whole batch instead.
        await tx.query("ROLLBACK TO SAVEPOINT local_chunk");
        failure = (await failOutbox(tx, event, error)).error;
        break;
      }
      await tx.query("RELEASE SAVEPOINT local_chunk");
      processed++;
    }
    const watermark = processed ? await advanceWatermark(tx, owner, agentId, options) : 0;
    return { processed, watermark, leased, empty, failure };
  });
}

export async function processOutbox(
  db: Store,
  owner: string,
  agentId: string,
  options?: {
    embeddingUrl?: string;
    maxEvents?: number;
    leaseMs?: number;
    modelFingerprint?: string;
    chunkVersion?: number;
    generation?: number;
    onEvent?: (event: OutboxEvent) => Promise<void> | void;
  },
) {
  const limit = Math.max(1, Math.min(10000, options?.maxEvents ?? 100));
  let processed = 0;
  let failed = 0;
  let lastError: string | null = null;
  let watermark = 0;
  await refreshDueProjections(db, owner, agentId, options);
  const local = !options?.embeddingUrl && !options?.onEvent && options?.leaseMs === undefined;
  while (processed < limit) {
    let event: OutboxEvent | null;
    if (local) {
      const batch = await localOutboxBatch(db, owner, agentId, limit - processed, options);
      processed += batch.processed;
      if (batch.processed) watermark = batch.watermark;
      if (batch.failure !== null) {
        failed++;
        lastError = batch.failure;
        break;
      }
      if (batch.empty) break;
      if (!batch.leased) continue;
      event = batch.leased;
    } else {
      event = await claimOutbox(db, owner, agentId, { leaseMs: options?.leaseMs });
      if (!event) break;
    }
    try {
      await options?.onEvent?.(event);
      const result = await db.transaction(async (tx) => {
        const lease = await tx.query(
          "SELECT event_id FROM memory_outbox WHERE event_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND processed_at IS NULL FOR UPDATE",
          [event.event_id, event.lease_token],
        );
        if (!lease.rows.length) throw Error("Expired lease");
        let selected = options;
        if (options?.embeddingUrl && boundedMode()) {
          const { servingGeneration } = await import("./pg-generation.ts");
          const generation = await servingGeneration(
            tx,
            owner,
            agentId,
            options.modelFingerprint ?? modelFingerprint(),
          );
          if (options.generation !== undefined && options.generation !== generation)
            throw Error("Consumer generation is no longer active");
          selected = { ...options, generation };
        }
        await handleOutboxEvent(tx, options?.embeddingUrl, event, selected);
        const ack = await completeOutbox(tx, event, selected);
        if (!ack.completed) throw Error("Lost lease");
        return ack;
      });
      if (!result.completed) {
        lastError = "Lease lost before completion";
        failed++;
        break;
      }
      processed++;
      watermark = result.watermark;
    } catch (error) {
      const result = await failOutbox(db, event, error);
      lastError = result.error;
      failed++;
      break;
    }
  }
  if (!watermark) watermark = await advanceWatermark(db, owner, agentId, options);
  return { processed, failed, lastError, watermark };
}

export async function projectionChunks(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const { rows } = await db.query<{
    fact_key: string;
    revision: number;
    chunk_no: number;
    content_hash: string;
    index_id: string | null;
  }>(
    `SELECT c.fact_key,c.revision,c.chunk_no,c.content_hash,c.index_id
 FROM memory_chunks c
 JOIN memory_projection p
   ON p.owner=c.owner AND p.agent_id=c.agent_id AND p.fact_key=c.fact_key AND p.revision=c.revision
 WHERE c.owner=$1 AND c.agent_id=$2 AND p.usable
   AND c.model_fingerprint=$3 AND c.generation=$4
 ORDER BY c.fact_key,c.chunk_no`,
    [owner, agentId, options?.modelFingerprint ?? modelFingerprint(), options?.generation ?? 1],
  );
  return rows;
}

// Enqueue one rebuild event per usable projection for a target model generation.
// Consumers must process outbox events with the same fingerprint/generation so
// chunks for different model generations never share rows or watermarks.
export async function enqueueGenerationRebuild(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const fingerprint = options?.modelFingerprint ?? modelFingerprint();
  const chunkVersion = options?.chunkVersion ?? CHUNK_VERSION;
  const generation = options?.generation ?? 1;
  await ensureIndexState(db, owner, agentId, options);
  const { rows: maxRows } = await db.query<{ revision: number }>(
    "SELECT coalesce(max(revision),0) AS revision FROM personal_events WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  const revision = Number(maxRows[0].revision);
  let cursor = 0,
    facts = 0,
    enqueued = 0;
  // Page by the stable per-scope revision, never by a name which can be
  // erased. Concurrent corrections already have their own ordered event.
  for (;;) {
    const {
      rows: [page],
    } = await db.query<{ last: number; facts: number; enqueued: number }>(
      `
      WITH page AS MATERIALIZED (
        SELECT fact_key,revision FROM memory_projection
        WHERE owner=$1 AND agent_id=$2 AND usable AND revision>$3 AND revision<=$4
        ORDER BY revision LIMIT 256
      ), added AS (
        INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
        SELECT $1,$2,$4,fact_key,'generation',$5 || fact_key FROM page
        ON CONFLICT(owner,agent_id,dedupe_key) DO NOTHING RETURNING event_id
      )
      SELECT coalesce(max(revision),$3)::int AS last,count(*)::int AS facts,
        (SELECT count(*)::int FROM added) AS enqueued FROM page`,
      [
        owner,
        agentId,
        cursor,
        revision,
        `generation:${fingerprint}:${chunkVersion}:${generation}:${revision}:`,
      ],
    );
    facts += page.facts;
    enqueued += page.enqueued;
    cursor = page.last;
    if (page.facts < 256) break;
  }
  return { revision, facts, enqueued, modelFingerprint: fingerprint, generation };
}

// A generation may only be switched into the read path after its watermark has
// caught up, the shared outbox has no pending events and every usable projection
// has at least one chunk under that exact fingerprint/generation.
export async function validateGenerationSwitch(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const fingerprint = options?.modelFingerprint ?? modelFingerprint();
  const chunkVersion = options?.chunkVersion ?? CHUNK_VERSION;
  const generation = options?.generation ?? 1;
  const state = await indexState(db, owner, agentId, options);
  const { rows: maxRows } = await db.query<{ revision: number }>(
    "SELECT coalesce(max(revision),0) AS revision FROM personal_events WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  const revision = Number(maxRows[0].revision);
  const { rows: pendingRows } = await db.query<{ count: string | number }>(
    "SELECT count(*) AS count FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL AND NOT (operation IN ('scheduled','boundary') AND attempts=0 AND next_attempt_at>now())",
    [owner, agentId],
  );
  let cursor = 0,
    expectedFacts = 0,
    missingCount = 0;
  const missing: string[] = [];
  while (cursor < revision) {
    const { rows: expectedRows } = await db.query<{
      revision: number;
      fact_key: string;
      data: FactData | null;
      hashes: string[] | null;
    }>(
      `SELECT p.fact_key,p.revision,e.data,(
    SELECT array_agg(c.chunk_no::text||':'||c.content_hash ORDER BY c.chunk_no) FROM memory_chunks c
    WHERE c.owner=p.owner AND c.agent_id=p.agent_id AND c.fact_key=p.fact_key
     AND c.revision=p.revision AND c.model_fingerprint=$3 AND c.generation=$4
   ) AS hashes FROM memory_projection p LEFT JOIN personal_events e
    ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.revision=p.revision AND e.fact_key=p.fact_key
    WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable AND p.revision>$5 AND p.revision<=$6
    ORDER BY p.revision LIMIT 256`,
      [owner, agentId, fingerprint, generation, cursor, revision],
    );
    expectedFacts += expectedRows.length;
    for (const { fact_key, data, hashes, revision: id } of expectedRows) {
      cursor = id;
      if (data && hashes) {
        const fields = { ...data, key: fact_key };
        const expected = chunkText(chunkVersion === 2 ? pgLabel(fields) : retrievalText(fields));
        if (
          expected.length === hashes.length &&
          expected.every((text, i) => i + ":" + contentHash(text) === hashes[i])
        )
          continue;
      }
      missingCount++;
      if (missing.length < 64) missing.push(fact_key);
    }
    if (expectedRows.length < 256) break;
  }
  const {
    rows: [end],
  } = await db.query<{ current: number; busy: boolean }>(
    `
    SELECT coalesce(max(revision),0) AS current,
      EXISTS(SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL
        AND NOT(operation IN ('scheduled','boundary') AND attempts=0 AND next_attempt_at>statement_timestamp()))
        OR EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND next_boundary<=statement_timestamp()) AS busy
    FROM personal_events WHERE owner=$1 AND agent_id=$2`,
    [owner, agentId],
  );
  const changed = end.current !== revision || end.busy;
  const pendingOutbox = Number(pendingRows[0].count);
  const consumedThrough = state?.consumed_through_revision ?? null;
  return {
    ok:
      !changed &&
      Boolean(state) &&
      consumedThrough !== null &&
      consumedThrough >= revision &&
      pendingOutbox === 0 &&
      missingCount === 0,
    modelFingerprint: fingerprint,
    chunkVersion,
    generation,
    revision,
    consumedThrough,
    pendingOutbox,
    expectedFacts,
    chunkedFacts: expectedFacts - missingCount,
    missing,
    missingCount,
    changed,
  };
}

export async function indexState(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  const { rows } = await db.query<{
    model_fingerprint: string;
    chunk_version: number;
    generation: string | number;
    consumed_through_revision: number;
  }>(
    `SELECT model_fingerprint,chunk_version,generation,consumed_through_revision
 FROM memory_index_state
 WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND chunk_version=$4 AND generation=$5`,
    [
      owner,
      agentId,
      options?.modelFingerprint ?? modelFingerprint(),
      options?.chunkVersion ?? CHUNK_VERSION,
      options?.generation ?? 1,
    ],
  );
  return rows[0] ?? null;
}

export async function resetIndexState(
  db: Store,
  owner: string,
  agentId: string,
  options?: { modelFingerprint?: string; chunkVersion?: number; generation?: number },
) {
  await ensureIndexState(db, owner, agentId, options);
  await db.query(
    `UPDATE memory_index_state SET consumed_through_revision=0,updated_at=now()
 WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND chunk_version=$4 AND generation=$5`,
    [
      owner,
      agentId,
      options?.modelFingerprint ?? modelFingerprint(),
      options?.chunkVersion ?? CHUNK_VERSION,
      options?.generation ?? 1,
    ],
  );
}
