import { channel } from "node:diagnostics_channel";
import { AppError } from "./errors.ts";
import { type Candidate, judgeConfigured, judgeMemory } from "./memory-judge.ts";
import {
  denseOrder,
  expandedOrder,
  literalLookup,
  needsClarification,
  personalMatch,
  rankLocal,
  relationAliases,
  revisionTerms,
  topicAliases,
  weekdayAliases,
} from "./memory-rank.ts";
import { boundedMode } from "./pg-bounded.ts";
import { boundedCandidates, memoryReadCurrent as current } from "./pg-lookup.ts";
import { pgEnabled, pgSearch } from "./pg-memory.ts";
import { asksForMatches, dayShortlist, idChoices } from "./read-order.ts";
import { referenceContinuation } from "./reference-continuation.ts";
import { conflictMatcher, incompatible } from "./suspension-policy.ts";
import { pageScores } from "./vector-pages.ts";

export { incompatible };

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { addressKeys } from "./address-policy.ts";
import type { Store } from "./db.ts";
import {
  advanceSnapshot,
  resolveFacts,
  SnapshotLimitError,
  scope,
  snapshot,
  usable,
} from "./personal.ts";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

// Ranking decides which facts enter review, not their numeric IDs in the
// model prompt. Equal sets must send identical bytes even if ANN ties move.
// Only sort a copy, then map verified quotes back by key in retrieval order.
export async function judgeRetrievedMemory(
  text: string,
  candidates: readonly Candidate[],
  send: typeof fetch = fetch,
) {
  if (!candidates.length || candidates.length > 8) return;
  const positions = new Map(candidates.map(({ key }, i) => [key, i]));
  if (positions.size !== candidates.length) return;
  const ordered = [...candidates].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const result = await judgeMemory(text, ordered, send);
  if (!result) return;
  const order = (a: string, b: string) => positions.get(a)! - positions.get(b)!;
  result.evidence.sort((a, b) => order(a.key, b.key));
  result.uncertain.sort(order);
  return result;
}

// A negative instruction about summaries is not a request for a derivative.
// Limit negation to the immediate verb phrase; a later positive request or
// a dependency walk still opts out of the named-source preference.
export function requestsDerivedMemory(text: string) {
  if (/依赖|上游|前提|前置|假设/u.test(text)) return true;
  for (const match of text.matchAll(/推测|推断|结论|摘要|归纳|总结/gu)) {
    const prefix = text.slice(Math.max(0, match.index - 32), match.index);
    const negative =
      /(?:别|不要|不用|无需|不必|不想|不能|请勿|避免|拒绝)(?:再|只|急着|直接|随便|擅自|过早|现在|先|去|给我|帮我|替我|为我|做出|作出|生成|提供|给出|引用|展示|查看|看|读|作|做|下|用|要|的|\s){0,9}$/u.exec(
        prefix,
      );
    if (
      !negative ||
      /(?:并非|不是|没有说|不代表|并不|不)$/u.test(prefix.slice(0, negative.index))
    ) {
      return true;
    }
  }
  return false;
}

const draft = z.object({
  key: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[\p{L}\p{N}_.:-]+$/u),
  value: z.string().trim().min(1).max(600),
});

function extract(text: string) {
  // A question can quote "key: value" or a time. It is not an assertion.
  if (/[?？]["”」』）)]*$/u.test(text)) return null;
  const lookup = literalLookup(text);
  if (lookup && !/[=：:]/u.test(lookup.intent)) return null;
  const match = /^(.{1,80}?)[=：:]\s*(.+)$/u.exec(text);
  const address = /^(?:我)?(?:已经|刚|现在)?(?:搬到了|搬去了|搬到|住在)(.{2,80}?)了?[。！]?$/u.exec(
    text,
  );
  const changeAddress =
    /^(?:我的)?(收货地址|家庭住址|办公地址|公司地址|配送地址|住址)(?:已|现在)?(?:改为|改成|变更为|换成)(.{2,80}?)了?[。！]?$/u.exec(
      text,
    );
  const result = draft.safeParse(
    changeAddress
      ? { key: changeAddress[1], value: changeAddress[2] }
      : address
        ? { key: "住址", value: address[1] }
        : match
          ? { key: match[1].trim(), value: match[2] }
          : null,
  );
  return result.success ? result.data : null;
}
// Both channels search the same authorized rows. Never turn a cache hit into a fact.
export async function recallVectors(
  url: string | undefined,
  query: string,
  rows: { label: string; score: number }[],
  snapshotToken?: object,
  valid?: () => Promise<boolean>,
  pageScope?: string,
) {
  if (
    !url ||
    process.env.MYMUSE_VECTOR_RECALL !== "true" ||
    !query.trim() ||
    !rows.length ||
    rows.length > 100000
  )
    return false;
  const ms = Number(process.env.MYMUSE_VECTOR_TIMEOUT_MS ?? 3500);
  try {
    const timeoutMs = Number.isFinite(ms) ? Math.max(100, Math.min(600000, ms)) : 3500;
    let scores: number[];
    if (process.env.MYMUSE_VECTOR_INCREMENTAL === "true") {
      const coldMs = process.env.MYMUSE_VECTOR_TIMEOUT_MS === undefined ? 12000 : timeoutMs;
      scores = await pageScores(
        url,
        query.slice(0, 800),
        rows,
        timeoutMs,
        snapshotToken,
        coldMs,
        process.env.MYMUSE_VECTOR_TIMEOUT_MS === undefined ? valid : undefined,
        pageScope,
      );
    } else {
      const response = await internalJson(url, "/v1/memory/search", {
        traceId: randomUUID(),
        spiffeId: runtimeSpiffeId(),
        timeoutMs,
        body: { query: query.slice(0, 800), candidates: rows.map((r) => r.label.slice(0, 800)) },
      });
      if (response.status !== 200) return false;
      scores = z
        .array(z.number().min(-1.001).max(1.001))
        .length(rows.length)
        .parse((response.body as { scores: unknown }).scores);
    }
    // Reserve semantic hits without displacing confirmed rule matches or exact keys.
    const families = new Set<string>();
    for (const i of denseOrder(scores)) {
      if (families.size >= 64) break;
      const s = scores[i];
      // Below the strong threshold only break zero-score ties on the suggestions
      // endpoint. Never promote weak matches to execution context or over lexical hits.
      if (s < 0.38 && (!snapshotToken || families.size >= 8)) break;
      // Keep recurring forms from taking every dense slot. Exact IDs retain their lexical score.
      const family = rows[i].label.normalize("NFKC").replace(/\d+/g, "#");
      if (families.has(family)) continue;
      const rank = families.size;
      families.add(family);
      if (s < 0.38) {
        if (rows[i].score === 0) rows[i].score = Number.EPSILON * s;
        continue;
      }
      rows[i].score += rank < 4 ? 1.1 + 0.3 * s - 0.04 * rank : 0.45 * s;
    }
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    channel("mymuse.vector.degraded").publish({
      cause: ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ABORT_ERR"].includes(code ?? "")
        ? code
        : "invalidOrUnavailable",
    });
    return false;
  }
}
export async function rankCandidates(
  url: string | undefined,
  text: string,
  candidates: { label: string; score: number }[],
) {
  if (!url || !text.trim() || !candidates.length) return false;
  try {
    const response = await internalJson(url, "/v1/memory/rank", {
      traceId: randomUUID(),
      spiffeId: runtimeSpiffeId(),
      timeoutMs: 3500,
      body: { query: text.slice(0, 800), candidates: candidates.map((c) => c.label.slice(0, 800)) },
    });
    if (response.status !== 200) return false;
    const scores = z
      .array(z.number().min(-1.001).max(1.001))
      .length(candidates.length)
      .parse((response.body as { scores: unknown }).scores);
    candidates.forEach((c, i) => {
      c.score += scores[i];
    });
    return true;
  } catch {
    return false;
  }
}
type State = Awaited<ReturnType<typeof snapshot>>;
// One short-lived, read-only entry per store. Explicit historical reads never use it.
// Immutable labels are scoped by snapshot identity. Never reuse a score,
// implicit conflict, or model response between requests.
type ReadState = Pick<State, "revision" | "facts" | "instant" | "boundary" | "isRetired">;
function visibleRows(state: ReadState) {
  return state.facts
    .filter((f) => usable(f) && !state.isRetired(f.value) && !state.isRetired(f.nextStep ?? ""))
    .map((f) => ({ fact: f, label: [f.key, f.value, f.nextStep].filter(Boolean).join(" ") }));
}
const labels = new WeakMap<ReadState, ReturnType<typeof visibleRows>>();
const prepared = new WeakMap<ReadState, ReturnType<typeof revisionTerms>>();
const bases = new WeakMap<ReadState, NonNullable<ReturnType<typeof revisionTerms>>["base"]>();
const latest = new WeakMap<
  Store,
  { owner: string; agentId: string; loading: Promise<State>; timer?: ReturnType<typeof setTimeout> }
>();
async function recent(db: Store, owner: string, agentId: string): Promise<State> {
  const entry = latest.get(db);
  let prior: State | undefined;
  if (entry?.owner === owner && entry.agentId === agentId) {
    const state = await entry.loading;
    if (await current(db, owner, agentId, state)) {
      // Expire on idle, not mid-session. A timer that already fired must
      // never be refreshed, and a revision or validity edge always wins.
      if (latest.get(db) === entry) entry.timer?.refresh();
      return state;
    }
    if (latest.get(db) !== entry) return recent(db, owner, agentId);
    prior = state;
  }
  if (entry) clearTimeout(entry.timer);
  const next: {
    owner: string;
    agentId: string;
    loading: Promise<State>;
    timer?: ReturnType<typeof setTimeout>;
  } = {
    owner,
    agentId,
    loading: prior
      ? advanceSnapshot(db, owner, agentId, prior).then((state) => {
          if (!state) return snapshot(db, owner, agentId, undefined, undefined, true);
          const base = prior && prepared.get(prior)?.base;
          if (base) bases.set(state, base);
          return state;
        })
      : snapshot(db, owner, agentId, undefined, undefined, true),
  };
  latest.set(db, next);
  const expire = () => {
    if (latest.get(db) === next) latest.delete(db);
  };
  try {
    const state = await next.loading;
    if (latest.get(db) === next) next.timer = setTimeout(expire, 30000).unref();
    return state;
  } catch (error) {
    expire();
    throw error;
  }
}

import { budget } from "./budget.ts";

// Bound simultaneous 100k candidate arrays before allocating them. Waiters
// keep their own deadline and never hold a partially scored snapshot.
const waiting = new Set<() => void>();
let active = 0;
async function enterIncremental() {
  const signal = budget.getStore();
  signal?.throwIfAborted();
  if (active < 2) {
    active++;
    return;
  }
  if (waiting.size >= 32) throw new AppError("Memory search busy", 503);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      waiting.delete(next);
    };
    const cancel = () => {
      cleanup();
      reject(signal?.reason ?? new AppError("Memory search busy", 503));
    };
    const timer = setTimeout(cancel, 12000);
    const next = () => {
      cleanup();
      resolve();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.add(next);
  });
}
function releaseIncremental() {
  const next = waiting.values().next().value;
  if (next) next();
  else active--;
}
type Vocabulary = (question: string) => Promise<string[]>;
export async function suggest(
  db: Store,
  owner: string,
  raw: unknown,
  url?: string,
  vocabulary?: Vocabulary,
) {
  let pending: Promise<string[]> | undefined;
  const once: Vocabulary = (text) => (pending ??= vocabulary?.(text) ?? Promise.resolve([]));
  for (let i = 0; i < 2; i++) {
    const limited =
      process.env.MYMUSE_VECTOR_INCREMENTAL === "true" &&
      process.env.MYMUSE_VECTOR_RECALL === "true" &&
      !pgEnabled();
    if (limited) await enterIncremental();
    try {
      budget.getStore()?.throwIfAborted();
      const result = await attemptSuggest(db, owner, raw, url, once);
      if (result) return result;
    } finally {
      if (limited) releaseIncremental();
    }
  }
  throw new AppError("记忆已变化，请刷新。", 409);
}
async function attemptSuggest(
  db: Store,
  owner: string,
  raw: unknown,
  url: string | undefined,
  vocabulary: Vocabulary,
) {
  const { agentId, text, semantic, from, retrievalHints, expandQuery } = z
    .object({
      agentId: scope,
      text: z.string().trim().min(1).max(800),
      from: z.iso.datetime({ offset: true }).optional(),
      semantic: z.boolean().default(false),
      expandQuery: z.boolean().default(false),
      retrievalHints: z.array(z.string().trim().min(2).max(16)).max(16).optional(),
    })
    .parse(raw);
  let live =
    !from &&
    (expandQuery ||
      Boolean(retrievalHints?.length) ||
      pgEnabled() ||
      (process.env.MYMUSE_VECTOR_INCREMENTAL === "true" &&
        process.env.MYMUSE_VECTOR_RECALL === "true"));
  const timing = channel("mymuse.memory.stage");
  let tick = performance.now();
  function mark(stage: string) {
    if (!timing.hasSubscribers) return;
    const now = performance.now();
    timing.publish({ stage, ms: now - tick });
    tick = now;
  }
  const fact = extract(text);
  // A verbatim search may quote someone else's restriction. Conditions
  // outside the quoted span still take the full conflict path.
  const readLiteral = !semantic && !fact && literalLookup(text);
  const matches = conflictMatcher(readLiteral ? readLiteral.intent : text);
  const mode =
    live && pgEnabled() && !semantic && !fact && !matches.active ? boundedMode() : undefined;
  // The bounded path needs vocabulary before vector retrieval. Share even
  // a timed-out result with ranking to keep a single provider deadline.
  let vocabularyRequest: ReturnType<typeof vocabulary> | undefined;
  const once = () => {
    vocabularyRequest ??= vocabulary(text);
    return vocabularyRequest;
  };
  const withHints = (hints: string[]) =>
    [
      text,
      ...weekdayAliases(text),
      ...relationAliases(text),
      ...new Set(topicAliases(text)),
      ...hints,
    ].join(" ");
  let batch =
    mode === "on"
      ? await boundedCandidates(db, owner, agentId, text, url, async () => {
          if (!(expandQuery || retrievalHints?.length) || text.length > 192 || literalLookup(text))
            return text;
          return withHints(retrievalHints ?? (await once()));
        })
      : undefined;
  let state: ReadState;
  let restricted = false;
  try {
    state = batch
      ? batch.state
      : live
        ? await recent(db, owner, agentId)
        : await snapshot(db, owner, agentId, from);
  } catch (error) {
    // A disabled or shadow backend can encounter a scope beyond the
    // legacy snapshot limit. Consult only scoped keys/terms. No outbound
    // expansion, sidecar, automatic action, conflict or historical claim.
    if (!(error instanceof SnapshotLimitError) || from || semantic || fact || matches.active)
      throw error;
    const {
      rows: [schema],
    } = await db.query<{ ready: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='memory_projection'::regclass AND attname='search_terms' AND NOT attisdropped) AS ready",
    );
    if (!schema?.ready) throw error;
    restricted = true;
    live = true;
    batch = await boundedCandidates(db, owner, agentId, text, undefined, async () => text);
    state = batch.state;
  }
  mark("snapshot");

  const priorAddress =
    fact && addressKeys.includes(fact.key)
      ? state.facts.find((f) => f.key === fact?.key && usable(f))?.value
      : undefined;
  const nextAddress = fact?.value;
  const visible = labels.get(state) ?? visibleRows(state);
  if (live) labels.set(state, visible);
  // A summary can quote the source verbatim. A matching entity on an
  // observed fact is stronger than dozens of near-identical derived rows.
  // Don't change the candidate order for observations, explicit summary
  // requests, quotes or dependency walks.
  const preferSource =
    !fact && !semantic && !readLiteral && !matches.active && !requestsDerivedMemory(text);
  const candidates = visible.map(({ fact: f, label }) => {
    const implicit =
      f.key !== fact?.key &&
      (matches(f.key + " " + f.value) ||
        matches(f.nextStep ?? "") ||
        Boolean(
          priorAddress &&
            nextAddress &&
            priorAddress.length >= 4 &&
            priorAddress !== nextAddress &&
            [f.value, f.nextStep ?? ""].some(
              (value) => value.includes(priorAddress) && !value.includes(nextAddress),
            ),
        ));

    const namedSource =
      preferSource &&
      f.layer === "fact" &&
      f.key.length >= 2 &&
      f.key.length <= text.length &&
      text.includes(f.key) &&
      !/^[\da-z._:-]+$/iu.test(f.key);
    return {
      key: f.key,
      revision: f.revision,
      namedSource,
      value: f.value,
      nextStep: f.nextStep,
      label,
      implicit,
      // Long verbatim evidence must remain visible even when the same
      // observation also triggers a broad conflict rule.
      score:
        (fact?.key === f.key ? 10 : text.length >= 8 && f.value === text ? 9 : implicit ? 5 : 0) +
        (batch?.priority.get(f.revision) ?? 0) +
        (namedSource ? 3 : 0),
    };
  });
  // Optional query vocabulary must never become an observation, instruction
  // or change to conflict assessment. Ignore hints for writes and judgments.
  const eligible =
    !restricted &&
    (expandQuery || retrievalHints?.length) &&
    !semantic &&
    !fact &&
    !from &&
    text.length <= 192 &&
    candidates.length > 0 &&
    !batch?.constraints.dependencies &&
    !batch?.constraints.literals.length &&
    !literalLookup(text) &&
    !candidates.some((c) => c.implicit);
  // Start only after all eligibility checks. Build the local term table
  // while the approved vocabulary request is in flight.
  const pendingHints = eligible && !retrievalHints ? once() : undefined;
  if (live && !prepared.has(state)) {
    prepared.set(state, revisionTerms(candidates, bases.get(state)));
    bases.delete(state);
  }
  mark("prepare");
  const hints = eligible ? (retrievalHints ?? (await pendingHints) ?? []) : [];
  mark("expand");
  const expand = Boolean(eligible);
  const expansion = hints.length ? "used" : eligible ? "unavailable" : "off";
  const anchors = expand ? new Set(topicAliases(text)) : undefined;
  const lookup = expand ? withHints(hints) : text;
  // Long recurring templates can fill all slots. Reserve up to half for
  // concentrated lexical evidence in expanded, read-only lookups.
  const density = expand && candidates.length > 8 ? new Float64Array(candidates.length) : undefined;
  const detail = expand ? undefined : batch?.constraints.detail;
  rankLocal(detail ?? lookup, candidates, prepared.get(state), expand, density, anchors);
  const concise: typeof candidates = [];
  if (density) {
    if (anchors?.size && /本人|我/.test(text)) {
      for (let i = 0; i < density.length; i++) {
        if (density[i] > 0 && personalMatch(text, candidates[i].label, anchors)) density[i] *= 1.5;
      }
    }
    for (const i of denseOrder(density, Number.EPSILON)) {
      if (concise.length === 4 || !density[i]) break;
      concise.push(candidates[i]);
    }
  }
  mark("lexical");
  let retrievalSummary: Record<string, unknown> | undefined;
  let vectorRecall = false;
  if (restricted) {
    retrievalSummary = {
      mode: "lexical",
      bounded: true,
      reason: "snapshot_limit",
      degraded: true,
      incomplete: true,
      actionsPaused: true,
      candidates: candidates.length,
      results: candidates.length,
    };
  } else if (pgEnabled() && !from && (candidates.length || batch)) {
    const found = batch
      ? batch.found
      : url
        ? await pgSearch(db, url, owner, agentId, lookup).catch(() => null)
        : null;
    let hits = 0;
    for (const item of candidates) {
      const score = found?.scores.get(item.revision);
      if (detail !== "" && score !== undefined && score >= 0.38) {
        item.score += 1.1 + 0.3 * score;
        hits++;
      }
    }
    vectorRecall = hits > 0;
    retrievalSummary = {
      mode: "pgvector",
      ...(batch
        ? {
            bounded: true,
            candidates: candidates.length,
            clarificationRequired: batch.ambiguous,
            ...(batch.cancelled ? { reason: "vector_cancelled" } : {}),
            ...(batch.constraints.issue ? { clarificationReason: batch.constraints.issue } : {}),
          }
        : {}),
      degraded: !found,
      incomplete: found?.incomplete ?? true,
      actionsPaused: !found || found.incomplete,
      results: hits,
    };
  } else if (!process.env.MYMUSE_RETRIEVAL_BACKEND) {
    vectorRecall = await recallVectors(
      url,
      lookup,
      candidates,
      live ? state : undefined,
      () => current(db, owner, agentId, state),
      live ? JSON.stringify([owner, agentId]) : undefined,
    );
  }
  mark("vector");
  const literal =
    !batch?.cancelled && !fact && !semantic && !candidates.some((c) => c.implicit)
      ? (batch?.constraints.literals[0] ?? literalLookup(text))
      : undefined;
  if (literal && !batch?.constraints.dependencies) {
    const matches = candidates.filter((c) => literal(c.label)).sort((a, b) => b.score - a.score);
    const ambiguous = batch?.ambiguous || matches.length > 1;
    const list = Boolean(
      batch &&
        !restricted &&
        !batch.quoteLimited &&
        matches.length > 1 &&
        batch.found &&
        !batch.found.incomplete &&
        asksForMatches(literal.intent),
    );
    if (live && !(await current(db, owner, agentId, state))) return undefined;
    return {
      affected: [] as string[],
      semanticStatus: "off",
      semanticAvailable: judgeConfigured(),
      evidence: [] as { key: string; observation: string; prior: string }[],
      uncertain: restricted || ambiguous ? matches.slice(0, 8).map((c) => c.key) : [],
      revision: state.revision,
      fact,
      ranked: false,
      vectorRecall,
      retrieval: retrievalSummary,
      judged: false,
      conflicts: [] as string[],
      // A list explicitly requested by the user can include multiple
      // verified matches. Singular questions and overflow still abstain.
      related: list
        ? matches.slice(0, 8).map((c) => c.key)
        : !ambiguous && matches.length === 1
          ? [matches[0].key]
          : [],
      expansion,
      literalStatus: ambiguous ? "ambiguous" : matches.length ? "unique" : "missing",
    };
  }
  if (candidates.length > 64) {
    const scores = Float64Array.from(candidates, (row) => row.score);
    const best: typeof candidates = [];
    for (const i of denseOrder(scores, -Infinity)) {
      best.push(candidates[i]);
      if (best.length === 64) break;
    }
    candidates.length = 0;
    candidates.push(...best);
  } else candidates.sort((a, b) => b.score - a.score);
  const ranked =
    vectorRecall ||
    (!restricted &&
      !process.env.MYMUSE_RETRIEVAL_BACKEND &&
      (await rankCandidates(url, text, candidates)));

  const top = candidates.sort((a, b) => b.score - a.score).slice(0, 8);
  if (detail === "" && batch?.ambiguous && !restricted && !semantic && !fact) {
    const layers = new Map(visible.map(({ fact }) => [fact.revision, fact.layer]));
    top.splice(
      0,
      top.length,
      ...dayShortlist(
        candidates,
        (row) => layers.get(row.revision) === "fact",
        (row) => batch.dayRank.get(row.revision) ?? 0,
      ),
    );
  }
  if (
    batch?.ambiguous &&
    !restricted &&
    !semantic &&
    !fact &&
    !expand &&
    !batch.constraints.day &&
    !batch.constraints.dependencies &&
    !batch.constraints.literals.length &&
    !batch.constraints.topic &&
    !candidates.some((c) => c.implicit) &&
    candidates.length <= 8
  ) {
    const goals = new Set(
      visible.filter((r) => r.fact.layer === "goal").map((r) => r.fact.revision),
    );
    idChoices(text, batch.constraints.businessId, top, (row) => goals.has(row.revision));
  }
  if (concise.length) {
    const extra = concise.filter((row) => !top.includes(row));
    for (let i = top.length - 1; i >= 0 && extra.length; i--) {
      if (
        !top[i].namedSource &&
        !(text.length >= 8 && top[i].value === text) &&
        !concise.includes(top[i])
      )
        top[i] = extra.pop()!;
    }
  }
  if (expand && top.length > 1) {
    const permutation = expandedOrder(top, concise, text, pendingHints ? hints.slice(0, 4) : []);
    const previous = top.slice();
    permutation.forEach((index, i) => {
      top[i] = previous[index];
    });
    channel("mymuse.vector.permutation").publish(permutation);
  }
  if (expand && top.some((c) => c.namedSource) && !top.some((c) => c.value === text)) {
    top.sort((a, b) => Number(b.namedSource) - Number(a.namedSource));
  }
  if (
    batch &&
    preferSource &&
    !batch.ambiguous &&
    !restricted &&
    !batch.priority.size &&
    !top.some((c) => c.namedSource || c.implicit || c.value === text)
  ) {
    const better = referenceContinuation(text, top, visible);
    if (better !== undefined) top.unshift(...top.splice(better, 1));
  }
  mark("order");
  if (mode === "shadow" && !restricted) {
    const projected = await boundedCandidates(
      db,
      owner,
      agentId,
      text,
      url,
      async () => lookup,
    ).catch(() => null);
    const shadowIds = new Set(
      projected ? visibleRows(projected.state).map((r) => r.fact.revision) : [],
    );
    channel("mymuse.memory.shadow").publish({
      comparable: projected?.state.revision === state.revision && Boolean(projected?.found),
      candidates: shadowIds.size,
      reference: top.length,
      matched: top.filter((c) => shadowIds.has(c.revision)).length,
    });
  }
  const conflicts = new Set(candidates.filter((c) => c.implicit).map((c) => c.key));
  const priorCandidates = top.filter((c) => c.key !== fact?.key);
  const verdict = semantic ? await judgeRetrievedMemory(text, priorCandidates) : undefined;
  const judged = !!verdict;
  const semanticStatus = !semantic
    ? "off"
    : !priorCandidates.length
      ? "empty"
      : !judgeConfigured()
        ? "unconfigured"
        : judged
          ? "verified"
          : "unavailable";
  // A disagreement is a reason to ask the user, never to prefill a suspension.
  const uncertain = new Set(verdict?.uncertain);
  if (restricted || batch?.ambiguous) for (const item of top) uncertain.add(item.key);
  if (expand && top.length > 1) {
    for (const other of top.slice(1, 4)) {
      if (needsClarification(text, top[0].value, other.value)) {
        uncertain.add(top[0].key);
        uncertain.add(other.key);
      }
    }
  }
  if (verdict) {
    const confirmed = new Set(verdict.evidence.map((e) => e.key));
    for (const item of priorCandidates) {
      if (conflicts.has(item.key) && !confirmed.has(item.key)) {
        conflicts.delete(item.key);
        uncertain.add(item.key);
      }
    }
    for (const k of confirmed) conflicts.add(k);
  }
  const direct = [...conflicts].filter((k) => k !== fact?.key).slice(0, 16);
  // Simulate replacing the edited fact and pausing suggested roots without changing stored history.
  let affected: string[] = [];
  if (fact || direct.length) {
    const simulated = state.facts.map((f) => ({
      ...f,
      ...(f.key === fact?.key ? { revision: state.revision + 1, suspends: [], depends: [] } : {}),
      ...(direct.includes(f.key) ? { status: "suspended" as const } : {}),
    }));
    const prior = new Set(state.facts.filter(usable).map((f) => f.key));
    affected = resolveFacts(simulated)
      .filter(
        (f) => prior.has(f.key) && f.key !== fact?.key && !direct.includes(f.key) && !usable(f),
      )
      .map((f) => f.key);
  }
  if (live && !(await current(db, owner, agentId, state))) {
    return undefined;
  }
  return {
    affected,
    expansion,
    semanticStatus,
    semanticAvailable: judgeConfigured(),
    evidence: verdict?.evidence ?? [],
    uncertain: [...uncertain],
    revision: state.revision,
    fact,
    ranked,
    vectorRecall,
    retrieval: retrievalSummary,
    judged,
    conflicts: direct,
    related: top.map((c) => c.key),
  };
}
