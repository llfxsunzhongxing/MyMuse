import { z } from "zod";
import type { Store } from "./db.ts";
import { boundedReadReply, canDisplay, readNote } from "./engine/bounded-read.ts";
import { AppError } from "./errors.ts";
import { loadRetiredPolicy } from "./memory-projection.ts";
import {
  type Fact,
  personalView,
  SnapshotLimitError,
  snapshot,
  snapshotLimit,
} from "./personal.ts";
import { boundedMode } from "./pg-bounded.ts";
import { memoryReadCurrent, readWindow } from "./pg-lookup.ts";
import { type DisplayRetry, pgEnabled } from "./pg-memory.ts";

// Only the authenticated owner's default assistant is exposed on this screen.
// Count a short prefix of events before doing any JSON aggregation. An owner
// with many versions but few keys can still request the full management view.
const compactAfter = 256;
const pageSize = 24;
const agent = "default";
const name = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}_.:-]+$/u);
const viewQuery = z
  .object({
    history: name.optional(),
    manage: z.literal("1").optional(),
    before: z.coerce.number().int().positive().max(2147483647).optional(),
    expected: z.coerce.number().int().nonnegative().max(2147483647).optional(),
  })
  .strict();
async function size(db: Store, owner: string) {
  const {
    rows: [scope],
  } = await db.query<{ revision: number; indexed: boolean; compact: boolean }>(
    `
    SELECT coalesce((SELECT max(revision) FROM personal_events WHERE owner=$1 AND agent_id=$2),0) AS revision,
           EXISTS(SELECT 1 FROM personal_events WHERE owner=$1 AND agent_id=$2 ORDER BY revision OFFSET $3 LIMIT 1) AS compact,
           (SELECT count(*)=3 FROM pg_attribute WHERE attrelid='memory_projection'::regclass
             AND attname IN ('search_terms','vector_model','vector_revision') AND NOT attisdropped) AS indexed`,
    [owner, agent, compactAfter],
  );
  return scope;
}
async function mayManage(db: Store, owner: string, revision: number) {
  if (revision <= snapshotLimit) return true;
  const {
    rows: [row],
  } = await db.query<{ can: boolean }>(
    `
    SELECT NOT EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2
      ORDER BY revision OFFSET $3 LIMIT 1) AS can`,
    [owner, agent, snapshotLimit],
  );
  return row.can;
}
export async function mobilePersonalView(db: Store, owner: string, raw: unknown) {
  const query = viewQuery.parse(raw);
  const { revision, compact, indexed } = await size(db, owner);
  const canManage = !compact || (await mayManage(db, owner, revision));
  if (compact && (!query.manage || !canManage)) {
    // No action stamp, tasks, history, quality score or ledger from a partial snapshot.
    return { mode: "lookup" as const, revision, canManage, indexed };
  }
  let state: Awaited<ReturnType<typeof personalView>>;
  try {
    state = await personalView(db, owner, { agentId: agent, history: query.history });
  } catch (error) {
    // A concurrent import or a projection still catching up can invalidate
    // the initial size probe. Do not expose a partial agenda or cost total.
    if (!(error instanceof SnapshotLimitError)) throw error;
    return { mode: "lookup" as const, revision, canManage: false, indexed };
  }
  if (query.before !== undefined && state.revision !== query.expected)
    throw new AppError("记忆已变化，请从最新一页重新查看。", 409);
  const paged = state.facts.length > compactAfter;
  const rows = paged
    ? state.facts.filter((f) => query.before === undefined || f.revision < query.before)
    : state.facts;
  const facts = paged ? rows.slice(0, pageSize) : rows;
  const agenda = state.facts.filter(
    (f) =>
      f.layer === "goal" &&
      /^承诺:[a-f0-9]{24}$/.test(f.key) &&
      ((f.status === "active" && f.due) ||
        (f.status === "done" && Date.parse(f.from) >= Date.now() - 30 * 86400000)),
  );
  const active = agenda
    .filter((f) => f.status === "active")
    .sort((a, b) => Date.parse(a.due!) - Date.parse(b.due!));
  const done = agenda.filter((f) => f.status === "done");
  const shown = new Set(facts.map((f) => f.revision));
  return {
    mode: "full" as const,
    revision: state.revision,
    facts,
    versions: state.versions,
    quality: {
      ...state.quality,
      helpfulCount: state.quality.helpful.length,
      helpful: state.quality.helpful.filter((n) => shown.has(n)),
    },
    ledger: state.ledger
      ? {
          ...state.ledger,
          unsubmitted: state.ledger.unsubmitted.slice(0, pageSize),
          remaining: Math.max(0, state.ledger.unsubmitted.length - pageSize),
        }
      : undefined,
    agenda: paged ? [...active.slice(0, pageSize), ...done.slice(0, pageSize)] : undefined,
    counts: { active: active.length, done: done.length },
    paged,
    next: rows.length > facts.length ? facts.at(-1)?.revision : undefined,
  };
}

type Choice = { key: string; revision: number; day: string };
const readInput = z.union([
  z.object({ text: z.string().trim().min(1).max(800) }).strict(),
  z.object({ key: name, revision: z.int().positive().max(2147483647) }).strict(),
]);

// PostgreSQL uses a five-connection pool. Limit large display queries, leaving
// slots for version checks, calendar reads and completion feedback. A waiter
// owns no connection and must not outlive the client's deadline.
type Gate = { active: number; waiting: Set<() => void> };
const gates = new WeakMap<Store, Gate>();
// The first searches after a restart can spend 3500 ms in one SQL stage.
// Let the first pair finish, while reserving 10 s of the 15 s HTTP budget
// for embedding, the two independently bounded reads and serialization.
const maxWaitMs = 5000;
export async function withMobileReadSlot<T>(
  db: Store,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
) {
  const busy = () => new AppError("有多条记忆正在查阅，请稍后重试。", 503);
  if (signal?.aborted) throw busy();
  let gate = gates.get(db);
  if (!gate) {
    gate = { active: 0, waiting: new Set() };
    gates.set(db, gate);
  }
  const lane = gate;
  if (lane.active < 2) lane.active++;
  else {
    if (lane.waiting.size >= 8) throw busy();
    await new Promise<void>((resolve, reject) => {
      const finish = (acquired: boolean) => {
        if (!lane.waiting.delete(grant)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (acquired) resolve();
        else reject(busy());
      };
      const grant = () => finish(true);
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, maxWaitMs);
      lane.waiting.add(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    if (signal?.aborted) throw busy();
    return await read();
  } finally {
    const next = lane.waiting.values().next().value;
    if (next) next();
    else lane.active--;
  }
}

// Share a single retry between vector and candidate SQL. Reserve enough time
// for the next 3.5 s statement(s), version check and response. SQLSTATE 57014
// also covers manual cancellation, which must not be replayed.
export function mobileReadRetry(
  signal?: AbortSignal,
  clock = () => performance.now(),
): DisplayRetry {
  const start = clock();
  let spent = false;
  return (stage, error) => {
    if (
      spent ||
      signal?.aborted ||
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "57014" ||
      !/statement timeout/i.test(error.message) ||
      clock() - start >= (stage === "vector" ? 5500 : 9500)
    )
      return false;
    spent = true;
    return true;
  };
}

export async function mobileRead(
  db: Store,
  owner: string,
  raw: unknown,
  url?: string,
  signal?: AbortSignal,
) {
  const input = readInput.parse(raw);
  const retry = mobileReadRetry(signal);
  const scoped = await size(db, owner);
  const choices: Choice[] = [];
  if (scoped.indexed) {
    const text =
      "text" in input ? input.text : "查看记录「" + input.key + "」版本 " + input.revision;
    const resolve = () =>
      boundedReadReply(
        db,
        owner,
        agent,
        text,
        pgEnabled() && boundedMode() === "on" ? url : undefined,
        { filters: {}, choices: (rows) => choices.push(...rows), retry },
      );
    const reply =
      scoped.revision >= snapshotLimit && "text" in input
        ? await withMobileReadSlot(db, signal, resolve)
        : await resolve();
    return { reply, choices };
  }
  // Small daily installations have no optional pgvector tables. Search
  // their already authorized current facts locally. Never fall back from
  // an explicit key+revision to a similar title or a newer version.
  const exact = "key" in input;
  const text = exact ? input.key : input.text;
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
  const unavailable = () => ({ reply: readNote + "这条记录当前不可用，请重新查询。", choices });
  const rows: Fact[] = [];
  if (!scoped.compact) {
    const state = await snapshot(db, owner, agent, undefined, undefined, true);
    const term = normalize(text);
    rows.push(
      ...state.facts.filter(
        (f) =>
          canDisplay(f, state.isRetired) &&
          (exact
            ? f.key === input.key && f.revision === input.revision
            : [f.key, f.value, f.businessId ?? ""].some((v) => normalize(v).includes(term))),
      ),
    );
    rows.sort(
      (a, b) =>
        Number(normalize(b.key) === term) - Number(normalize(a.key) === term) ||
        b.revision - a.revision,
    );
    if (!(await memoryReadCurrent(db, owner, agent, state))) return unavailable();
  } else {
    // Without an index a full-text scan could monopolize the database.
    // This path uses only the requested key and verifies both time axes.
    const w = await readWindow(db, owner, agent);
    if (w.due) return { reply: readNote + "索引正在更新，请稍后重试。", choices };
    const retired = await loadRetiredPolicy(db, owner, agent, w.instant);
    const { rows: current } = await db.query<{ data: Fact }>(
      `
      SELECT e.data FROM memory_projection p JOIN personal_events e
        ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.fact_key=p.fact_key AND e.revision=p.revision
      WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=$3 AND p.usable AND NOT p.stale AND p.status='active'
        AND p.valid_from<=$4::timestamptz AND (p.valid_until IS NULL OR p.valid_until>$4::timestamptz)
        AND e.valid_time @> $4::timestamptz
        AND NOT EXISTS(SELECT 1 FROM personal_events n WHERE n.owner=p.owner AND n.agent_id=p.agent_id
          AND n.fact_key=p.fact_key AND n.revision>p.revision AND n.valid_time @> $4::timestamptz)`,
      [owner, agent, text, w.instant],
    );
    const f = current[0]?.data;
    if (f && canDisplay(f, retired) && (!exact || f.revision === input.revision)) rows.push(f);
    if (!(await memoryReadCurrent(db, owner, agent, { ...w, boundary: w.boundary ?? undefined })))
      return unavailable();
  }
  if (exact && !rows.length) return unavailable();
  if (!rows.length)
    return {
      reply:
        readNote +
        (scoped.compact ? "暂时只能按完整记录名查阅。" : "没有匹配的当前记录，请换个关键词。"),
      choices,
    };
  if (rows.length > 1) {
    for (const f of rows.slice(0, 5))
      choices.push({
        key: f.key,
        revision: f.revision,
        day: new Date(f.from).toISOString().slice(0, 10),
      });
    return { reply: readNote + "找到多条记录，请点选或补充关键词。", choices };
  }
  const f = rows[0];
  return { reply: readNote + "\n" + f.key + "（版本 " + f.revision + "）\n" + f.value, choices };
}
