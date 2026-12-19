import { AppError } from "./errors.ts";
import { judgeConfigured, judgeMemory } from "./memory-judge.ts";
import { prepareTerms, rankLocal } from "./memory-rank.ts";
import { conflictMatcher, incompatible } from "./suspension-policy.ts";
import { pageScores } from "./vector-pages.ts";
import {
  retrieve,
  retrievalConfig,
  sidecarAnnBackend,
  type RetrievalMode,
  type RetrievalRow,
} from "./retrieval.ts";

export { incompatible };

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { addressKeys } from "./address-policy.ts";
import type { Store } from "./db.ts";
import { resolveFacts, scope, snapshot, usable } from "./personal.ts";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

const draft = z.object({
  key: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[\p{L}\p{N}_.:-]+$/u),
  value: z.string().trim().min(1).max(600),
});

function extract(text: string) {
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
      scores = await pageScores(url, query.slice(0, 800), rows, timeoutMs, snapshotToken);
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
    const order = scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s);
    const families = new Set<string>();
    for (const { s, i } of order) {
      if (families.size >= 64 || s < 0.3) break;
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
  } catch {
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
const prepared = new WeakMap<State, ReturnType<typeof prepareTerms>>();
const latest = new WeakMap<
  Store,
  { owner: string; agentId: string; loading: Promise<State>; timer?: ReturnType<typeof setTimeout> }
>();
async function current(db: Store, owner: string, agentId: string, state: State) {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT
 coalesce(max(revision),0)=$3 AND statement_timestamp()>=$4::timestamptz
 AND ($5::timestamptz IS NULL OR statement_timestamp()<$5::timestamptz) AS ok
 FROM personal_events WHERE owner=$1 AND agent_id=$2`,
    [owner, agentId, state.revision, state.instant, state.boundary ?? null],
  );
  return rows[0].ok;
}
async function recent(db: Store, owner: string, agentId: string): Promise<State> {
  const entry = latest.get(db);
  if (entry?.owner === owner && entry.agentId === agentId) {
    const state = await entry.loading;
    if (await current(db, owner, agentId, state)) return state;
    if (latest.get(db) !== entry) return recent(db, owner, agentId);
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
    loading: snapshot(db, owner, agentId, undefined, undefined, true),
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
export async function suggest(db: Store, owner: string, raw: unknown, url?: string) {
  for (let i = 0; i < 2; i++) {
    const result = await attemptSuggest(db, owner, raw, url);
    if (result) return result;
  }
  throw new AppError("记忆已变化，请刷新。", 409);
}
async function attemptSuggest(db: Store, owner: string, raw: unknown, url?: string) {
  const { agentId, text, semantic, from } = z
    .object({
      agentId: scope,
      text: z.string().trim().min(1).max(800),
      from: z.iso.datetime({ offset: true }).optional(),
      semantic: z.boolean().default(false),
    })
    .parse(raw);
  const live =
    !from &&
    process.env.MYMUSE_VECTOR_INCREMENTAL === "true" &&
    process.env.MYMUSE_VECTOR_RECALL === "true";
  const state = live ? await recent(db, owner, agentId) : await snapshot(db, owner, agentId, from);
  const matches = conflictMatcher(text);
  const fact = extract(text);

  const priorAddress =
    fact && addressKeys.includes(fact.key)
      ? state.facts.find((f) => f.key === fact?.key && usable(f))?.value
      : undefined;
  const nextAddress = fact?.value;
  const candidates = state.facts
    .filter((f) => usable(f) && !state.isRetired(f.value) && !state.isRetired(f.nextStep ?? ""))
    .map((f) => {
      const label = [f.key, f.value, f.nextStep].filter(Boolean).join(" ");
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

      return {
        key: f.key,
        value: f.value,
        nextStep: f.nextStep,
        label,
        implicit,
        score: fact?.key === f.key ? 10 : implicit ? 5 : 0,
      };
    });
  if (live && !prepared.has(state)) prepared.set(state, prepareTerms(candidates));
  rankLocal(text, candidates, prepared.get(state));
  let retrievalSummary: Record<string, unknown> | undefined;
  const retrievalMode = retrievalConfig().mode;
  const retrievalEnabled =
    Boolean(url) &&
    Boolean(process.env.MYMUSE_RETRIEVAL_BACKEND) &&
    candidates.length > 0 &&
    !process.env.MYMUSE_RETRIEVAL_DISABLED;
  if (retrievalEnabled) {
    const rows: RetrievalRow[] = state.facts.filter(usable).map((f) => ({
      owner,
      agentId,
      factKey: f.key,
      revision: f.revision,
      text: [f.key, f.value, f.nextStep].filter(Boolean).join(" "),
      status: f.status,
      usable: usable(f),
      validFrom: f.from,
      validUntil: f.until,
      blockedBy: f.blocked,
      chunkId: `${f.key}#${f.revision}#0`,
    }));
    const response = await retrieve({
      owner,
      agentId,
      query: text,
      rows,
      mode: retrievalMode as RetrievalMode,
      ann: retrievalMode === "lexical" ? undefined : sidecarAnnBackend(url!, 3500),
    });
    for (const [rank, result] of response.results.entries()) {
      const candidate = candidates.find((item) => item.key === result.factKey);
      if (!candidate) continue;
      candidate.score +=
        result.source === "exact-key" ? 4 : (1.2 - Math.min(0.5, rank * 0.05)) * Math.max(0, result.score);
    }
    retrievalSummary = {
      mode: response.mode,
      effectiveMode: response.effectiveMode,
      merge: response.merge,
      degraded: response.degraded,
      degradedReason: response.degradedReason,
      incomplete: response.incomplete,
      actionsPaused: response.actionsPaused,
      staleDropped: response.staleDropped,
      scopeViolations: response.scopeViolations,
      results: response.results.length,
    };
  }
  const vectorRecall = await recallVectors(url, text, candidates, live ? state : undefined);
  candidates.sort((a, b) => b.score - a.score).splice(64);
  const ranked = vectorRecall || (await rankCandidates(url, text, candidates));

  const top = candidates.sort((a, b) => b.score - a.score).slice(0, 8);
  const conflicts = new Set(candidates.filter((c) => c.implicit).map((c) => c.key));
  const priorCandidates = top.filter((c) => c.key !== fact?.key);
  const verdict = semantic ? await judgeMemory(text, priorCandidates) : undefined;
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
