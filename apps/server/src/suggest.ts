import { judgeConfigured, judgeMemory } from "./memory-judge.ts";
import { rankLocal } from "./memory-rank.ts";
import { incompatible } from "./suspension-policy.ts";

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
    const response = await internalJson(url, "/v1/memory/search", {
      traceId: randomUUID(),
      spiffeId: runtimeSpiffeId(),
      timeoutMs: Number.isFinite(ms) ? Math.max(100, Math.min(600000, ms)) : 3500,
      body: { query: query.slice(0, 800), candidates: rows.map((r) => r.label.slice(0, 800)) },
    });
    if (response.status !== 200) return false;
    const scores = z
      .array(z.number().min(-1.001).max(1.001))
      .length(rows.length)
      .parse((response.body as { scores: unknown }).scores);
    // Reserve semantic hits without displacing confirmed rule matches or exact keys.
    const order = scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s);
    const families = new Set<string>();
    for (const { s, i } of order) {
      if (s < 0.38 || families.size >= 64) break;
      // Keep recurring forms from taking every dense slot. Exact IDs retain their lexical score.
      const family = rows[i].label.normalize("NFKC").replace(/\d+/g, "#");
      if (families.has(family)) continue;
      const rank = families.size;
      families.add(family);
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
export async function suggest(db: Store, owner: string, raw: unknown, url?: string) {
  const { agentId, text, semantic, from } = z
    .object({
      agentId: scope,
      text: z.string().trim().min(1).max(800),
      from: z.iso.datetime({ offset: true }).optional(),
      semantic: z.boolean().default(false),
    })
    .parse(raw);
  const state = await snapshot(db, owner, agentId, from);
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
        (incompatible(text, f.key + " " + f.value) ||
          incompatible(text, f.nextStep ?? "") ||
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
  rankLocal(text, candidates);
  const vectorRecall = await recallVectors(url, text, candidates);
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
  const simulated = state.facts.map((f) => ({
    ...f,
    ...(f.key === fact?.key ? { revision: state.revision + 1, suspends: [], depends: [] } : {}),
    ...(direct.includes(f.key) ? { status: "suspended" as const } : {}),
  }));
  const prior = new Set(state.facts.filter(usable).map((f) => f.key));
  const affected = resolveFacts(simulated)
    .filter((f) => prior.has(f.key) && f.key !== fact?.key && !direct.includes(f.key) && !usable(f))
    .map((f) => f.key);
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
    judged,
    conflicts: direct,
    related: top.map((c) => c.key),
  };
}
