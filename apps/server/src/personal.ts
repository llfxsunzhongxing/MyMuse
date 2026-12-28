import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { z } from "zod";
import { addressKeys, addressPolicy, retiredMailboxPolicy } from "./address-policy.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { applyFactWrite } from "./memory-projection.ts";
import {
  BackgroundLockError,
  coordinateMemoryWrite,
  memoryAdmissionMs,
} from "./memory-write-queue.ts";
import { notifyCommittedFact } from "./outbox-wake.ts";
import { suspensionPolicy } from "./suspension-policy.ts";

const key = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}_.:-]+$/u);
const date = z.iso.datetime({ offset: true });
export const scope = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
  .default("default");
export const change = z
  .object({
    agentId: scope,
    expected: z.int().nonnegative(),
    key,
    value: z.string().trim().min(1).max(600),
    source: z.string().trim().min(1).max(200).default("用户确认"),
    evidence: z.string().max(3000).optional(),
    businessId: z
      .string()
      .regex(/^[a-z]{2}-\d{4}-\d{5}$/i)
      .optional(),
    layer: z.enum(["fact", "profile", "goal", "conclusion"]).default("fact"),
    status: z.enum(["active", "suspended", "disputed", "retracted", "done"]).default("active"),
    from: date.optional(),
    until: date.optional(),
    due: date.optional(),
    nextStep: z.string().max(240).optional(),
    suspends: z.array(key).max(16).optional(),
    depends: z.array(key).max(32).default([]),
  })
  .strict();
export type Fact = Omit<z.infer<typeof change>, "expected" | "agentId" | "depends" | "from"> & {
  revision: number;
  known: string;
  from: string;
  depends: { key: string; revision: number }[];
  blocked?: string[];
  completedFrom?: number;
  review?: { action: "incorrect" | "outdated" | "restore"; revision: number };
};
export function resolveFacts(rows: Fact[], stale = new Set<number>()) {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const children = new Map<string, Fact[]>();
  const queue: string[] = [];
  for (const r of rows) {
    r.blocked = stale.has(r.revision) ? ["地址已变更"] : [];
    for (const d of r.depends) {
      if (byKey.get(d.key)?.revision !== d.revision) r.blocked.push(d.key);
      const list = children.get(d.key) ?? [];
      list.push(r);
      children.set(d.key, list);
    }
    if (r.status !== "active" || r.blocked.length) queue.push(r.key);
  }
  // Only independent, explicitly confirmed facts can veto another fact.
  for (const source of rows)
    if (source.status === "active" && !stale.has(source.revision))
      for (const k of source.suspends ?? []) {
        const target = byKey.get(k);
        if (target && !target.blocked?.includes(source.key)) {
          target.blocked?.push(source.key);
          queue.push(k);
        }
      }
  const seen = new Set(queue);
  for (const parent of queue) {
    for (const child of children.get(parent) ?? []) {
      if (!child.blocked?.includes(parent)) child.blocked?.push(parent);
      if (!seen.has(child.key)) {
        seen.add(child.key);
        queue.push(child.key);
      }
    }
  }
  return rows;
}
export const usable = (r: Fact) => r.status === "active" && !r.blocked?.length;
// The bounded projection is the online read path above this size. Never let
// an old reader produce a partial action stamp from a truncated history.
export const snapshotLimit = 100_000;
export class SnapshotLimitError extends AppError {
  constructor() {
    super("当前范围超过十万条，完整状态暂不可用。请恢复有界检索或缩小范围。", 503);
  }
}
type SnapshotRows = {
  revision: number;
  facts: Fact[];
  at: string;
  addresses: string[];
  mailboxes: string[];
  instant?: string;
  boundary?: string;
};
const provenance = new WeakMap<
  object,
  { db: Store; owner: string; agentId: string; addresses: string[]; mailboxes: string[] }
>();
// A hint selects a query plan only. Never cache values, fact keys, versions
// or visibility. An old hint, another process writing, or a missing projection
// must not change the result. Bound the number of opaque scope hashes per pool.
const compactPlans = new WeakMap<Store, Set<string>>();
const compactKeyLimit = 128;
function markCompact(db: Store, token: string) {
  let plans = compactPlans.get(db);
  if (!plans) {
    plans = new Set();
    compactPlans.set(db, plans);
  }
  const oldest = plans.values().next();
  if (plans.size >= 64 && !oldest.done) plans.delete(oldest.value);
  plans.add(token);
}

// Seek the next distinct key using personal_history instead of visiting
// every superseded revision. Include *all* keys, even with no current row.
// A 129th key forces the regular complete query, never a partial stamp.
const compactSelection = `
 history_keys(fact_key,n) AS (
   (SELECT fact_key,1 FROM visible ORDER BY fact_key LIMIT 1)
   UNION ALL
   SELECT k.fact_key,h.n+1 FROM history_keys h CROSS JOIN LATERAL
     (SELECT fact_key FROM visible WHERE fact_key>h.fact_key ORDER BY fact_key LIMIT 1) k
   WHERE h.n <= ${compactKeyLimit}
 ),
 oversized AS (SELECT EXISTS(SELECT 1 FROM history_keys WHERE n>${compactKeyLimit}) AS blocked),
 selected AS (
   SELECT f.data,f.revision FROM history_keys h CROSS JOIN moment CROSS JOIN LATERAL
   (SELECT data,revision FROM visible WHERE fact_key=h.fact_key AND valid_time @> moment.at
    ORDER BY revision DESC LIMIT 1) f
 )
`;
const fullSelection = `
 oversized AS (SELECT CASE
   WHEN EXISTS (SELECT 1 FROM visible WHERE revision>${snapshotLimit}) THEN
     EXISTS (SELECT 1 FROM visible,moment WHERE valid_time @> moment.at
             GROUP BY fact_key ORDER BY fact_key OFFSET ${snapshotLimit} LIMIT 1)
   ELSE false END AS blocked),
 selected AS (SELECT DISTINCT ON (fact_key) data,revision FROM visible,moment
 WHERE valid_time @> moment.at ORDER BY fact_key,revision DESC)
`;

export async function snapshot(
  db: Store,
  owner: string,
  agentId = "default",
  valid?: string,
  known?: string,
  trackValidity = false,
) {
  // Projection keys include inactive rows that a complete live snapshot
  // would need to reason about. Use an index-only prefix test before JSON
  // aggregation or address scans. The source guard below is still required
  // for historical reads and databases with an incomplete projection.
  const quickLimit =
    valid || known
      ? ""
      : `WHERE NOT (
    SELECT CASE WHEN coalesce((SELECT max(revision) FROM personal_events WHERE owner=$1 AND agent_id=$2),0)>${snapshotLimit} THEN
    EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 ORDER BY revision OFFSET ${snapshotLimit} LIMIT 1)
    ELSE false END)`;
  const stream = trackValidity && !valid && !known && db.supportsTransaction;
  const token =
    !valid && !known && !trackValidity
      ? createHash("sha256")
          .update(JSON.stringify([owner, agentId]))
          .digest("hex")
      : undefined;
  const compact = token !== undefined && compactPlans.get(db)?.has(token) === true;
  const statement = (narrow: boolean) => {
    // Only skip a contact scan if no matching key has ever existed. Retired
    // values (including expired rows) are still needed for behavior checks.
    const includeHistory = (predicate: string, extra = "") => {
      const query = `ARRAY(SELECT DISTINCT data->>'value' FROM visible WHERE ${predicate}
        AND lower(valid_time)<=moment.at AND data->>'status'='active' ${extra})`;
      return narrow
        ? `CASE WHEN EXISTS(SELECT 1 FROM history_keys WHERE ${predicate}) THEN ${query} ELSE ARRAY[]::text[] END`
        : query;
    };
    return `
 WITH ${narrow ? "RECURSIVE" : ""} moment AS MATERIALIZED (SELECT coalesce($3::timestamptz,statement_timestamp()) AS at ${quickLimit}),
 visible AS NOT MATERIALIZED (SELECT * FROM personal_events WHERE owner=$1 AND agent_id=$2
 AND ($4::timestamptz IS NULL OR known_at <= $4)),
 ${narrow ? compactSelection : fullSelection}
 SELECT coalesce((SELECT max(revision) FROM visible),0) AS revision,
 ${
   trackValidity
     ? `moment.at::text AS instant,
 (SELECT min(edge)::text FROM (
 SELECT lower(valid_time) AS edge FROM visible UNION ALL SELECT upper(valid_time) FROM visible
 ) edges WHERE edge>moment.at) AS boundary,`
     : ""
 }
 to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
 CASE WHEN (SELECT blocked FROM oversized) THEN NULL ELSE ${stream ? "'[]'::json" : "coalesce((SELECT json_agg(data ORDER BY revision DESC) FROM selected),'[]')"} END AS facts,
 ${includeHistory("fact_key=ANY($5::text[])")} AS addresses,
 ${includeHistory("fact_key ~ '(邮箱|邮件地址)$'", "AND data->>'value' LIKE '%@%'")} AS mailboxes FROM moment`;
  };
  const sql = statement(compact);
  const args = [owner, agentId, valid ?? null, known ?? null, addressKeys];
  if (stream) {
    // Pin both the MVCC view and the exact database timestamp. Fetch
    // bounded batches rather than one large JSON value and its copies.
    const row = await db.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const {
        rows: [meta],
      } = await tx.query<SnapshotRows>(sql, args);
      if (!meta || meta.facts === null) throw new SnapshotLimitError();
      await tx.query(
        `DECLARE muse_facts NO SCROLL CURSOR FOR
       SELECT data FROM (SELECT DISTINCT ON (fact_key) data,revision FROM personal_events
       WHERE owner=$1 AND agent_id=$2 AND valid_time @> $3::timestamptz
       ORDER BY fact_key,revision DESC) f ORDER BY revision DESC`,
        [owner, agentId, meta.instant],
      );
      for (;;) {
        const { rows } = await tx.query<{ data: Fact }>("FETCH FORWARD 2048 FROM muse_facts");
        for (const { data } of rows) meta.facts.push(data);
        if (rows.length < 2048) break;
      }
      return meta;
    });
    return materialize(db, owner, agentId, row, true);
  }
  let [row] = (await db.query<SnapshotRows>(sql, args)).rows;
  if (compact && token && row?.facts === null) {
    compactPlans.get(db)?.delete(token);
    [row] = (await db.query<SnapshotRows>(statement(false), args)).rows;
  }
  if (!row || row.facts === null) throw new SnapshotLimitError();
  if (token && !compact && row.revision >= 1024 && row.facts.length <= compactKeyLimit)
    markCompact(db, token);
  return materialize(db, owner, agentId, row, trackValidity, !known && !valid);
}
function materialize(
  db: Store,
  owner: string,
  agentId: string,
  row: SnapshotRows,
  trackValidity: boolean,
  incremental = true,
) {
  const { revision, facts, at, addresses, mailboxes } = row;
  if (facts.length > snapshotLimit) throw new SnapshotLimitError();
  resolveFacts(facts);
  const retiredAddress = addressPolicy(addresses, facts);
  const retiredMailbox = retiredMailboxPolicy(mailboxes, facts);
  const isRetired = (text: string) => retiredAddress(text) || retiredMailbox(text);
  const stale = new Set(
    facts
      .filter(
        (f) =>
          (f.layer === "goal" || f.layer === "conclusion") &&
          (isRetired(f.value) || isRetired(f.nextStep ?? "")),
      )
      .map((f) => f.revision),
  );
  if (stale.size) resolveFacts(facts, stale);
  // Rolling quotas and carry-over change at Beijing midnight without an event.
  const monthly = facts.some(
    (f) => f.key === "交通报销额度" || f.key.startsWith("交通发票:") || f.layer === "goal",
  );
  const stamp = createHash("sha256")
    .update(
      JSON.stringify([
        agentId,
        revision,
        facts.map((f) => f.revision),
        ...(monthly ? [monthOf(at)] : []),
      ]),
    )
    .digest("hex");
  const { instant, boundary } = row;
  const state = {
    ...(trackValidity ? { instant, boundary } : {}),
    revision,
    facts,
    at,
    stamp,
    isRetired,
    isSuspended: suspensionPolicy(facts),
  };
  if (trackValidity && incremental)
    provenance.set(state, { db, owner, agentId, addresses, mailboxes });
  return state;
}

// Only replay a short contiguous suffix of currently effective, open-ended
// writes. A purge, clock edge, contact change or missing version needs the
// full bitemporal query. Never mutate a snapshot pinned by another reader.
export async function advanceSnapshot(
  db: Store,
  owner: string,
  agentId: string,
  prior: ReturnType<typeof materialize>,
) {
  const source = provenance.get(prior);
  if (
    !source ||
    source.db !== db ||
    source.owner !== owner ||
    source.agentId !== agentId ||
    !prior.instant
  )
    return;
  const { rows } = await db.query<{
    revision: number;
    fact_key: string;
    data: Fact;
    instant: string;
    at: string;
    safe: boolean;
  }>(
    `
 SELECT revision,fact_key,data,statement_timestamp()::text AS instant,
 to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
 statement_timestamp()>=$4::timestamptz
 AND ($5::timestamptz IS NULL OR statement_timestamp()<$5::timestamptz)
 AND valid_time @> statement_timestamp() AND upper_inf(valid_time) AS safe
 FROM personal_events WHERE owner=$1 AND agent_id=$2 AND revision>$3
 ORDER BY revision LIMIT 65`,
    [owner, agentId, prior.revision, prior.instant, prior.boundary ?? null],
  );
  if (!rows.length || rows.length > 64) return;
  const changes = new Map<string, Fact>();
  for (const [i, r] of rows.entries()) {
    if (
      !r.safe ||
      r.revision !== prior.revision + i + 1 ||
      !r.fact_key ||
      r.data.key !== r.fact_key ||
      r.data.revision !== r.revision ||
      addressKeys.includes(r.fact_key) ||
      /(邮箱|邮件地址)$/.test(r.fact_key)
    )
      return;
    changes.set(r.fact_key, r.data);
  }
  const facts = [...changes.values()].sort((a, b) => b.revision - a.revision);
  for (const f of prior.facts) if (!changes.has(f.key)) facts.push({ ...f });
  return materialize(
    db,
    owner,
    agentId,
    {
      facts,
      revision: prior.revision + rows.length,
      at: rows[0].at,
      instant: rows[0].instant,
      boundary: prior.boundary,
      addresses: source.addresses,
      mailboxes: source.mailboxes,
    },
    true,
  );
}
// Timing only. Nothing derived from the caller, stored values or SQL
// arguments leaves the operation, even for an untrusted diagnostic sink.
const appendTiming = channel("mymuse.memory.append");

export type AppendLocalFact = (raw: z.input<typeof change>) => Promise<Fact>;

type BackgroundCommit = { agentId: string; onCommit: ((db: Store) => void)[] };

// Only for a persisted, idempotent local operation such as recording a
// successful send. The callback must re-read its inputs through tx. Do not
// send, call a provider, or silently refresh a user-supplied version here.
type LocalWork<T> = (tx: Store, append: AppendLocalFact) => Promise<T>;
type LocalJob = {
  work: LocalWork<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  deadline: number;
};
const groups = new WeakMap<Store, Map<string, { count: number; tail?: LocalJob[] }>>();

// Only persisted local work may join. The first request starts immediately.
// While it runs, collect up to four consecutive jobs for the next commit.
export function coordinateBackgroundMemory<T>(
  db: Store,
  owner: string,
  agentId: string,
  work: LocalWork<T>,
): Promise<T> {
  if (!db.isPostgres)
    return coordinateMemoryWrite(db, owner, agentId, () =>
      work(db, (raw) => {
        if ((raw.agentId ?? "default") !== agentId) throw new AppError("后台写入范围已变化。", 409);
        return remember(db, owner, raw);
      }),
    );
  const scopes = groups.get(db) ?? new Map<string, { count: number; tail?: LocalJob[] }>();
  groups.set(db, scopes);
  const key = JSON.stringify([owner, agentId]);
  const scope = scopes.get(key) ?? { count: 0, tail: undefined };
  if (scope.count >= 64) return Promise.reject(new AppError("后台记忆写入繁忙，请稍后重试。", 503));
  scopes.set(key, scope);
  return new Promise<T>((resolve, reject) => {
    const job: LocalJob = {
      work,
      resolve: (v) => resolve(v as T),
      reject,
      deadline: performance.now() + memoryAdmissionMs,
    };
    scope.count++;
    if (
      scope.tail &&
      scope.tail.length < 4 &&
      process.env.MYMUSE_PG_GROUP_WRITES !== "false" &&
      job.deadline - scope.tail[0].deadline < 100
    ) {
      scope.tail.push(job);
      return;
    }
    const jobs = [job];
    scope.tail = jobs;
    const release = () => {
      if (scope.tail === jobs) scope.tail = undefined;
      scope.count -= jobs.length;
      if (!scope.count) scopes.delete(key);
    };
    void coordinateMemoryWrite(db, owner, agentId, async () => {
      if (scope.tail === jobs) scope.tail = undefined;
      return runLocalGroup(db, owner, agentId, jobs);
    }).then(
      (outcomes) => {
        release();
        for (const finish of outcomes) finish();
      },
      (error) => {
        release();
        for (const j of jobs) j.reject(error);
      },
    );
  });
}

async function runLocalGroup(db: Store, owner: string, agentId: string, jobs: LocalJob[]) {
  const deadline = jobs[0].deadline;
  const pending: BackgroundCommit = { agentId, onCommit: [] };
  const expired = () => new AppError("等待记忆写入超时，稍后重试。", 503);
  const result = await db.transaction(async (tx) => {
    // One checked-out connection for waiting, refreshing, CAS and publication.
    // Never widen a stricter lock_timeout. SET LOCAL expires at transaction end.
    // Set the transaction-local budget before taking the advisory lock.
    // MATERIALIZED enforces ordering. Read the effective setting in its
    // native unit (including min/s/ms), with zero meaning unlimited.
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (ms <= 0) throw expired();
      return ms;
    };
    const limit = `SELECT set_config('lock_timeout',
        least($1::int,nullif((extract(epoch FROM current_setting('lock_timeout')::interval)*1000)::bigint,0))::text,true) AS budget`;
    let admitted = false;
    try {
      await tx.query(
        `WITH configured AS MATERIALIZED (${limit})
           SELECT pg_advisory_xact_lock(hashtextextended($2, 19770502))
           FROM configured WHERE budget IS NOT NULL`,
        [remaining(), JSON.stringify(["mymuse.background.memory", owner, agentId])],
      );
      // Waiting for the scope lock consumed some of the end-to-end budget.
      const packed = jobs.length > 1 && process.env.MYMUSE_PG_PACK_SAVEPOINTS !== "false";
      if (!packed) await tx.query(limit, [remaining()]);
      if (performance.now() >= deadline) throw expired();
      // The transaction gets a fresh Store on every checkout. Share only
      // the pool's bounded plan hints so a hot stream does not rescan
      // all superseded revisions on every refresh. Reads, locks and CAS
      // stay on tx. A stale hint still runs the complete overflow check.
      const hints = compactPlans.get(db) ?? new Set<string>();
      compactPlans.set(db, hints);
      compactPlans.set(tx, hints);
      admitted = true;
      const outcomes: Array<() => void> = [];
      let open = false;
      for (const job of jobs) {
        if (performance.now() >= job.deadline) {
          outcomes.push(() => job.reject(expired()));
          continue;
        }
        if (packed) {
          // Release the preceding savepoint and install the next tighter
          // budget in one round trip. An aborted transaction still fails
          // at RELEASE, before any following callback can start.
          await tx.beginLocalEvent(Math.max(1, Math.floor(job.deadline - performance.now())), open);
          open = true;
        } else if (job !== jobs[0]) {
          // A previous job may have spent most of the admission budget.
          await tx.query(limit, [Math.max(1, Math.floor(job.deadline - performance.now()))]);
        }
        const mark = pending.onCommit.length;
        if (!packed && jobs.length > 1) await tx.query("SAVEPOINT local_event");
        try {
          if (performance.now() >= job.deadline) throw expired();
          const value = await job.work(tx, (raw) =>
            appendFact(tx, owner, raw, undefined, undefined, pending),
          );
          outcomes.push(() => job.resolve(value));
        } catch (error) {
          if (jobs.length === 1) throw error;
          await tx.query("ROLLBACK TO SAVEPOINT local_event");
          pending.onCommit.length = mark;
          const cause =
            (error as NodeJS.ErrnoException | null)?.code === "55P03"
              ? new BackgroundLockError("transaction")
              : error;
          outcomes.push(() => job.reject(cause));
        }
        // Releasing also detects a callback which swallowed a SQL error.
        if (!packed && jobs.length > 1) await tx.query("RELEASE SAVEPOINT local_event");
      }
      if (open) await tx.query("RELEASE SAVEPOINT local_event");
      return outcomes;
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "55P03")
        throw new BackgroundLockError(admitted ? "transaction" : "scope");
      throw error;
    }
  }, deadline);
  for (const notify of pending.onCommit) notify(db);
  return result;
}

export async function remember(
  db: Store,
  owner: string,
  raw: unknown,
  review?: Fact["review"],
  completedFrom?: number,
) {
  return appendFact(db, owner, raw, review, completedFrom);
}

async function appendFact(
  db: Store,
  owner: string,
  raw: unknown,
  review?: Fact["review"],
  completedFrom?: number,
  background?: BackgroundCommit,
) {
  const start = appendTiming.hasSubscribers ? performance.now() : null;
  const { agentId, expected, depends, ...input } = change.parse(raw);
  if (background && background.agentId !== agentId) throw new AppError("记忆写入范围已变化。", 409);
  // Without dependencies or a suspension, only the revision and DB clock
  // are needed. A competing append still loses on the unique revision.
  // On a plain immediate background write the same INSERT can check
  // the expected revision and choose the database time. Dated changes,
  // suspensions and dependencies still need the full validation below.
  const immediate = Boolean(
    background && !depends.length && !input.suspends?.length && !input.from && !input.until,
  );
  const state = immediate
    ? undefined
    : depends.length || input.suspends?.length
      ? await snapshot(db, owner, agentId, input.from)
      : await db
          .query<{ revision: number; at: string }>(
            `
      SELECT coalesce(max(revision),0) AS revision,
        to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM personal_events WHERE owner=$1 AND agent_id=$2`,
            [owner, agentId],
          )
          .then(({ rows }) => ({ ...rows[0], facts: [] as Fact[] }));
  const conflict = () => new AppError("记忆已发生变化，请刷新后重新确认。", 409);
  if (state && state.revision !== expected) throw conflict();
  const from = input.from ?? state?.at;
  const facts = state?.facts ?? [];
  if (input.until && (!from || Date.parse(input.until) <= Date.parse(from)))
    throw new AppError("失效时间须晚于生效时间。", 400);
  if (
    input.suspends?.length &&
    (depends.length ||
      input.suspends.includes(input.key) ||
      input.suspends.some((k) => !facts.some((f) => f.key === k)))
  )
    throw new AppError("暂停关联须引用已有的其他事实，且不能同时声明前置依赖。", 409);
  const refs = [...new Set(depends)].map((k) => {
    const fact = facts.find((f) => f.key === k);
    if (!fact || !usable(fact) || k === input.key)
      throw new AppError("依赖事实不可用或引用自身。", 409);
    return { key: k, revision: fact.revision };
  });
  // A replacement must not invalidate one of its own prerequisites.
  const closure = new Set(refs.map((r) => r.key));
  const index = new Map(facts.map((f) => [f.key, f]));
  for (const k of closure) for (const d of index.get(k)?.depends ?? []) closure.add(d.key);
  if (closure.has(input.key)) throw new AppError("发现循环依赖。", 409);
  const data = { ...input, review, completedFrom, revision: expected + 1, from, depends: refs };
  const checked = start === null ? 0 : performance.now();
  let begin = 0,
    logged = 0,
    projected = 0;
  const write = async (tx: Store) => {
    if (start !== null) begin = performance.now();
    const result = await tx.query<{ data: Fact }>(
      `
 WITH tick AS (SELECT greatest(date_trunc('milliseconds',clock_timestamp()),
 max(known_at)+interval '1 millisecond') AS ts,
 coalesce($5::timestamptz,date_trunc('milliseconds',statement_timestamp())) AS effective
 FROM personal_events WHERE owner=$1 AND agent_id=$2
 ${immediate ? "HAVING coalesce(max(revision),0)=$3::integer-1" : ""})
 INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT $1,$2,$3,$4,tstzrange(effective,$6,'[)'),ts,$7::jsonb||jsonb_build_object(
 ${immediate ? `'from',to_char(effective AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),` : ""}
 'known',
 to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM tick
 ON CONFLICT DO NOTHING RETURNING data`,
      [
        owner,
        agentId,
        expected + 1,
        input.key,
        from ?? null,
        input.until ?? null,
        JSON.stringify(data),
      ],
    );
    if (!result.rows.length) return null;
    if (start !== null) logged = performance.now();
    await applyFactWrite(tx, owner, agentId, {
      key: input.key,
      revision: expected + 1,
      from: result.rows[0].data.from,
      until: input.until,
    });
    if (start !== null) projected = performance.now();
    return result.rows[0].data;
  };
  const inserted = background ? await write(db) : await db.transaction(write);
  if (!inserted) throw conflict();
  const onCommit = (committed: Store) => {
    notifyCommittedFact(committed);
    if (start !== null)
      appendTiming.publish({
        precheck: checked - start,
        checkoutAndBegin: begin - checked,
        insert: logged - begin,
        projectionAndOutbox: projected - logged,
        commitAndNotify: performance.now() - projected,
      });
  };
  if (background) background.onCommit.push(onCommit);
  else onCommit(db);
  return inserted;
}
export const reviewInput = z.discriminatedUnion("action", [
  z
    .object({
      agentId: scope,
      expected: z.int().nonnegative(),
      key,
      revision: z.int().positive(),
      action: z.enum(["helpful", "incorrect", "outdated"]),
    })
    .strict(),
  z
    .object({
      agentId: scope,
      expected: z.int().nonnegative(),
      key,
      revision: z.int().positive(),
      action: z.literal("restore"),
      confirm: z.literal(true),
    })
    .strict(),
]);
export async function reviewMemory(db: Store, owner: string, raw: unknown) {
  const input = reviewInput.parse(raw);
  const { agentId, key, expected, revision, action } = input;
  const state = await snapshot(db, owner, agentId);
  const current = state.facts.find((f) => f.key === key);
  if (!current || state.revision !== expected) throw new AppError("记忆已变化，请刷新。", 409);
  if (action === "restore") {
    const target = (
      await db.query<{ data: Fact }>(
        "SELECT data FROM personal_events WHERE owner=$1 AND agent_id=$2 AND fact_key=$3 AND revision=$4",
        [owner, agentId, key, revision],
      )
    ).rows[0]?.data;
    if (
      !target ||
      revision >= current.revision ||
      target.status !== "active" ||
      Date.parse(target.from) > Date.parse(state.at) ||
      (target.until && Date.parse(target.until) <= Date.parse(state.at))
    )
      throw new AppError("该版本已过期或不可恢复。", 409);
    if (
      target.depends.some(
        (d) => !state.facts.some((f) => f.key === d.key && f.revision === d.revision && usable(f)),
      )
    )
      throw new AppError("依赖已变化，请手动核对并修正。", 409);
    if (
      target.suspends?.length ||
      current.suspends?.length ||
      target.layer === "goal" ||
      current.layer === "goal"
    )
      throw new AppError("涉及自动跟进或暂停关系，请手动修正。", 409);
    const { value, source, evidence, layer, until, due, nextStep } = target;
    return remember(
      db,
      owner,
      {
        agentId,
        expected,
        key,
        value,
        source,
        evidence,
        layer,
        until,
        due,
        nextStep,
        from: state.at,
        depends: target.depends.map((d) => d.key),
      },
      { action, revision },
    );
  }
  if (current.revision !== revision || !usable(current))
    throw new AppError("请先核对当前版本。", 409);
  if (action === "helpful") {
    await db.query(
      "INSERT INTO records(owner,kind,id,data) VALUES($1,'memory-helpful',$2,$3::jsonb) ON CONFLICT DO NOTHING",
      [owner, agentId + ":" + revision, JSON.stringify({ revision })],
    );
    return { revision: expected };
  }
  if (current.suspends?.length) throw new AppError("该记录会暂停其他事项，请手动修正。", 409);
  const { value, source, evidence, layer, until, due, nextStep } = current;
  return remember(
    db,
    owner,
    {
      agentId,
      expected,
      key,
      value,
      source,
      evidence,
      layer,
      until,
      due,
      nextStep,
      status: "disputed",
      depends: current.depends.map((d) => d.key),
      from: state.at,
    },
    { action, revision },
  );
}
async function memoryQuality(
  db: Store,
  owner: string,
  agentId: string,
  facts: Fact[],
  known?: string,
) {
  const pool = facts.filter((f) => !["done", "retracted"].includes(f.status));
  const active = pool.filter(usable);
  const ids = active.map((f) => agentId + ":" + f.revision);
  const helpful = ids.length
    ? (
        await db.query<{ data: { revision: number } }>(
          "SELECT data FROM records WHERE owner=$1 AND kind='memory-helpful' AND id=ANY($2::text[]) AND ($3::timestamptz IS NULL OR updated_at<=$3)",
          [owner, ids, known ?? null],
        )
      ).rows.map((r) => r.data.revision)
    : [];
  const evidenced = active.filter((f) => f.evidence?.trim()).length;
  const score = pool.length
    ? Math.round((60 * active.length + 20 * evidenced + 20 * helpful.length) / pool.length)
    : null;
  return {
    score,
    total: pool.length,
    active: active.length,
    evidenced,
    helpful,
    needsReview: pool.filter((f) => f.status === "disputed").length,
  };
}
export const queryMoment = z.object({
  agentId: scope,
  valid: date.optional(),
  known: date.optional(),
  history: key.optional(),
});
export async function personalView(db: Store, owner: string, query: unknown) {
  const { agentId, valid, known, history } = queryMoment.parse(query);
  const state = await snapshot(db, owner, agentId, valid, known);
  const versions = history
    ? (
        await db.query<{ data: Fact }>(
          "SELECT data FROM personal_events WHERE owner=$1 AND agent_id=$2 AND fact_key=$3 AND ($4::timestamptz IS NULL OR known_at <= $4) ORDER BY revision DESC LIMIT 100",
          [owner, agentId, history, known ?? null],
        )
      ).rows.map((r) => r.data)
    : [];
  const ledger = expenseSummary(state.facts, state.at);
  return {
    ...state,
    versions,
    ledger,
    monthly: monthlyReview(state),
    quality: await memoryQuality(db, owner, agentId, state.facts, known),
  };
}
// Rebuild from the bitemporal snapshot; never feed prior summaries back as facts.
const monthOf = (date: string) =>
  new Date(Date.parse(date) + 8 * 3600000).toISOString().slice(0, 7);
export function monthlyReview(state: Awaited<ReturnType<typeof snapshot>>) {
  const { at, facts, isSuspended, isRetired } = state;
  const month = monthOf(at);
  type Ref = { key: string; revision: number };
  const periods = new Map<
    string,
    { pending: Ref[]; unsubmitted: Ref[]; open: Ref[]; review: Ref[]; overdue: number }
  >();
  function bucket(m: string) {
    let row = periods.get(m);
    if (!row) {
      row = { pending: [], unsubmitted: [], open: [], review: [], overdue: 0 };
      periods.set(m, row);
    }
    return row;
  }
  for (const f of facts) {
    if (f.status === "done" || f.status === "retracted") continue;
    const ref = { key: f.key, revision: f.revision };
    if (f.key.startsWith("交通发票:")) {
      const [date, amount, status, ...extra] = f.value.split(/\s+/);
      if (
        !/^\d{4}-\d\d-\d\d$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date
      )
        continue;
      const m = date.slice(0, 7);
      if (m >= month) continue;
      if (
        !usable(f) ||
        extra.length ||
        !/^\d{1,8}(?:\.\d{1,2})?元?$/.test(amount) ||
        !["未提交", "待审批", "已通过"].includes(status)
      )
        bucket(m).review.push(ref);
      else if (status === "未提交") bucket(m).unsubmitted.push(ref);
      else if (status === "待审批") bucket(m).pending.push(ref);
      continue;
    }
    if (f.layer !== "goal") continue;
    const m = monthOf(f.from);
    if (m >= month) continue;
    const row = bucket(m);
    if (!usable(f) || [f.value, f.nextStep ?? ""].some((s) => isSuspended(s) || isRetired(s)))
      row.review.push(ref);
    else {
      row.open.push(ref);
      if (f.due && Date.parse(f.due) < Date.parse(at)) row.overdue++;
    }
  }
  const carry = Array.from(periods, ([period, row]) => ({ period, ...row })).sort((a, b) =>
    b.period.localeCompare(a.period),
  );
  return { month, carry };
}
function monthText(review: ReturnType<typeof monthlyReview>) {
  const lines = review.carry
    .slice(0, 3)
    .map(
      (r) =>
        r.period +
        " 未提交票据 " +
        r.unsubmitted.length +
        "，待审批 " +
        r.pending.length +
        "，未完成跟进 " +
        r.open.length +
        "（已到期 " +
        r.overdue +
        "），待核对 " +
        r.review.length,
    );
  return (
    review.month +
    " 跨月待办（往月票据不占本月额度，待核对项不可执行）：" +
    lines.join("；") +
    (review.carry.length > 3 ? "；另有更早月份，请查原始记录" : "")
  );
}
// Monetary values are summed in integer cents. An ambiguous entry blocks a balance.
export function expenseSummary(facts: Fact[], at: string) {
  const limit = facts.find((f) => f.key === "交通报销额度" && usable(f));
  if (!limit) return null;
  const cents = (s: string) => {
    const m = /^(?:每月\s*)?(\d{1,8})(?:\.(\d{1,2}))?\s*元?$/.exec(s);
    return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
  };
  const quota = cents(limit.value);
  if (quota === null) return null;
  const month = new Date(Date.parse(at) + 8 * 3600000).toISOString().slice(0, 7);
  let approved = 0,
    pending = 0;
  const unsubmitted: string[] = [];
  for (const f of facts) {
    if (!f.key.startsWith("交通发票:") || f.status === "retracted") continue;
    const [date, amount, status, ...extra] = f.value.split(/\s+/);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      extra.length ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      return null;
    if (!date.startsWith(month)) continue;
    const value = cents(amount ?? "");
    if (value === null || !usable(f)) return null;
    if (status === "已通过") approved += value;
    else if (status === "待审批") pending += value;
    else if (status === "未提交") unsubmitted.push(f.key);
    else return null;
  }
  return { month, quota, approved, pending, available: quota - approved - pending, unsubmitted };
}
export async function personalContext(db: Store, owner: string, agentId: string) {
  return (await personalProjection(db, owner, agentId)).entries;
}
export async function personalProjection(db: Store, owner: string, agentId: string) {
  const state = await snapshot(db, owner, agentId);
  const { isRetired, isSuspended } = state;
  const ledger = expenseSummary(state.facts, state.at);
  const entries = state.facts
    .filter((f) => !f.key.startsWith("交通发票:"))
    .map((f) => ({
      id: "personal:" + f.revision,
      scope: "thread" as const,
      layer: "task" as const,
      text:
        usable(f) &&
        !(
          ["goal", "conclusion"].includes(f.layer) &&
          (isSuspended(f.value) || isSuspended(f.nextStep ?? ""))
        ) &&
        !isRetired(f.value) &&
        !isRetired(f.nextStep ?? "")
          ? f.key +
            " = " +
            f.value +
            (f.nextStep ? "；下一步 " + f.nextStep : "") +
            (f.due ? "；截止 " + f.due : "")
          : f.key + (f.status === "done" ? " 已完成，不再跟进" : " 当前不可用，请先确认"),
      source: "个人状态 v" + f.revision,
      status:
        f.layer === "profile" || f.layer === "conclusion"
          ? ("inferred" as const)
          : ("observed" as const),
      updatedAt: f.known,
    }));
  if (ledger)
    entries.unshift({
      id: "personal:balance",
      scope: "thread",
      layer: "task",
      text:
        ledger.month +
        " 交通报销按待审批占用额度计算，已记录可用 " +
        (ledger.available / 100).toFixed(2) +
        " 元",
      source: "个人台账",
      status: "observed",
      updatedAt: state.at,
    });
  const review = monthlyReview(state);
  if (review.carry.length)
    entries.unshift({
      id: "personal:carry",
      scope: "thread",
      layer: "task",
      text: monthText(review),
      source: "个人状态跨月汇总",
      status: "observed",
      updatedAt: state.at,
    });
  return { entries, isRetired };
}
