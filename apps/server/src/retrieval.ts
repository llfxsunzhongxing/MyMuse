import { randomUUID } from "node:crypto";
import { rankLocal } from "./memory-rank.ts";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

// Replaceable retrieval backend with an explicit degradation switch. Callers pass
// only rows already authorized for one owner/agent scope; this module re-checks
// scope, current revision, status, dependency blocking and validity at read time.

export type RetrievalMode = "lexical" | "exact" | "ann" | "hybrid";
export type MergeStrategy = "weighted" | "rrf";

export type RetrievalRow = {
  owner: string;
  agentId: string;
  factKey: string;
  revision: number;
  text: string;
  status: string;
  usable: boolean;
  validFrom?: string;
  validUntil?: string | null;
  blockedBy?: string[];
  chunkId?: string;
  chunkNo?: number;
};

export type RetrievalCandidate = {
  factKey: string;
  revision: number;
  chunkId?: string;
  score: number;
  source: "exact-key" | "lexical" | "ann";
};

export type AnnQuery = {
  query: string;
  allowedIds: string[];
  k: number;
  timeoutMs: number;
  exact?: boolean;
};

export type AnnBackend = {
  search(query: AnnQuery): Promise<{ chunkId: string; score: number }[]>;
};

export type RetrievalRequest = {
  owner: string;
  agentId: string;
  query: string;
  now?: string;
  rows: RetrievalRow[];
  // Called after asynchronous ranking. Supply current, authorized versions
  // (including tombstones) for the requested keys. A read failure propagates.
  recheck?: (keys: readonly string[]) => Promise<RetrievalRow[]>;
  backlog?: number;
  mode?: RetrievalMode;
  merge?: MergeStrategy;
  limit?: number;
  ann?: AnnBackend;
  timeoutMs?: number;
  onDiagnostic?: (event: Record<string, unknown>) => void;
};

export type RetrievalResult = {
  factKey: string;
  revision: number;
  chunkId?: string;
  score: number;
  source: RetrievalCandidate["source"];
  text: string;
};

export type RetrievalResponse = {
  mode: RetrievalMode;
  effectiveMode: RetrievalMode;
  merge: MergeStrategy;
  degraded: boolean;
  degradedReason?: string;
  incomplete: boolean;
  actionsPaused: boolean;
  results: RetrievalResult[];
  staleDropped: number;
  scopeViolations: number;
  diagnostics: {
    rows: number;
    authorizedChunks: number;
    lexicalCandidates: number;
    exactKeyCandidates: number;
    annCandidates: number;
    annMs?: number;
    backlog?: number;
  };
};

export function retrievalConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = parseMode(env.MYMUSE_RETRIEVAL_BACKEND) ?? "lexical";
  const degradeMode = parseMode(env.MYMUSE_RETRIEVAL_DEGRADE) ?? "lexical";
  const backlogMax = Number(env.MYMUSE_RETRIEVAL_BACKLOG_MAX ?? 1000);
  const timeoutMs = Number(env.MYMUSE_RETRIEVAL_TIMEOUT_MS ?? 3500);
  const merge: MergeStrategy = env.MYMUSE_RETRIEVAL_MERGE === "rrf" ? "rrf" : "weighted";
  return {
    mode,
    degradeMode,
    merge,
    backlogMax: Number.isFinite(backlogMax) ? Math.max(0, backlogMax) : 1000,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.max(100, Math.min(600000, timeoutMs)) : 3500,
  };
}

function parseMode(value: string | undefined): RetrievalMode | undefined {
  return value === "lexical" || value === "exact" || value === "ann" || value === "hybrid"
    ? value
    : undefined;
}

const BUSINESS_ID = /\b[A-Z]{2}-\d{4}-\d{5}\b/gi;
const EMAIL = /[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}/gi;
const KEY_TOKEN = /[\p{Script=Han}A-Za-z0-9_.-]{1,40}(?::[\p{Script=Han}A-Za-z0-9_.-]{1,40})+/gu;

export function chunkKey(row: Pick<RetrievalRow, "factKey" | "revision" | "chunkNo" | "chunkId">) {
  return row.chunkId ?? `${row.factKey}#${row.revision}#${row.chunkNo ?? 0}`;
}

function factKeyOf(row: Pick<RetrievalRow, "factKey" | "revision">) {
  return `${row.factKey}#${row.revision}`;
}

function effective(row: RetrievalRow, nowMs: number) {
  return (
    Number.isFinite(nowMs) &&
    (row.validFrom == null || Date.parse(row.validFrom) <= nowMs) &&
    (row.validUntil == null || Date.parse(row.validUntil) > nowMs)
  );
}

// Choose the winner at this time before checking usability. A withdrawal
// suppresses its predecessor, a future or expired override does not.
function winners(rows: RetrievalRow[], at: number) {
  const latest = new Map<string, RetrievalRow>();
  for (const row of rows) {
    if (!effective(row, at)) continue;
    const prev = latest.get(row.factKey);
    if (
      !prev ||
      row.revision > prev.revision ||
      (row.revision === prev.revision && !isCurrent(row, at))
    )
      latest.set(row.factKey, row);
  }
  return latest;
}
function isCurrent(row: RetrievalRow, nowMs: number) {
  if (row.status !== "active" || !row.usable) return false;
  if (row.blockedBy?.length) return false;
  return effective(row, nowMs);
}

export function exactKeyCandidates(query: string, rows: RetrievalRow[]): RetrievalCandidate[] {
  const lowered = query.normalize("NFKC").trim().toLowerCase();
  const exactTokens = new Set<string>();
  for (const match of lowered.matchAll(BUSINESS_ID)) exactTokens.add(match[0]);
  for (const match of lowered.matchAll(EMAIL)) exactTokens.add(match[0]);
  if (/[\p{Script=Han}]{2,20}[:：]/u.test(query)) {
    for (const match of lowered.matchAll(KEY_TOKEN)) {
      const token = match[0].toLowerCase();
      if (token.includes(":") || token.includes("：")) exactTokens.add(token.replace("：", ":"));
    }
  }
  // A long verbatim excerpt is strong evidence, including evidence across
  // chunk boundaries. Never elevate an arbitrary substring of an identifier.
  const phrase = lowered.length >= 8 && !exactTokens.size ? lowered : undefined;
  if (!exactTokens.size && !phrase) return [];
  const out: RetrievalCandidate[] = [];
  for (const row of rows) {
    const text = row.text.normalize("NFKC").toLowerCase();
    const key = row.factKey.normalize("NFKC").toLowerCase();
    if (phrase && text.includes(phrase)) {
      out.push({
        factKey: row.factKey,
        revision: row.revision,
        chunkId: chunkKey(row),
        score: 1,
        source: "exact-key",
      });
      continue;
    }
    for (const token of exactTokens) {
      if (
        key === token ||
        key.endsWith(`:${token}`) ||
        (token.includes("@")
          ? [...text.matchAll(EMAIL)].some((m) => m[0] === token)
          : token.includes(":")
            ? text.includes(token)
            : [...text.matchAll(BUSINESS_ID)].some((m) => m[0] === token))
      ) {
        out.push({
          factKey: row.factKey,
          revision: row.revision,
          chunkId: chunkKey(row),
          score: 1,
          source: "exact-key",
        });
        break;
      }
    }
  }
  return out;
}

export function lexicalCandidates(query: string, rows: RetrievalRow[]): RetrievalCandidate[] {
  if (!query.trim() || !rows.length) return [];
  const scored = rows.map((row) => ({ label: row.text.slice(0, 800), score: 0, row }));
  rankLocal(query.slice(0, 800), scored);
  const matched = scored.filter((item) => item.score > 0);
  if (!matched.length) return [];
  const max = matched.reduce((best, item) => Math.max(best, item.score), 0) || 1;
  return matched
    .sort((a, b) => b.score - a.score || a.row.factKey.localeCompare(b.row.factKey))
    .slice(0, 128)
    .map((item) => ({
      factKey: item.row.factKey,
      revision: item.row.revision,
      chunkId: chunkKey(item.row),
      score: item.score / max,
      source: "lexical" as const,
    }));
}

export function mergeCandidates(
  candidates: RetrievalCandidate[],
  strategy: MergeStrategy,
): {
  factKey: string;
  revision: number;
  chunkId?: string;
  score: number;
  source: RetrievalCandidate["source"];
}[] {
  const bySource = new Map<RetrievalCandidate["source"], Map<string, RetrievalCandidate>>();
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.score)) continue;
    const list = bySource.get(candidate.source) ?? new Map<string, RetrievalCandidate>();
    const key = factKeyOf(candidate);
    if ((list.get(key)?.score ?? -Infinity) < candidate.score) list.set(key, candidate);
    bySource.set(candidate.source, list);
  }
  const merged = new Map<string, RetrievalCandidate & { exact: boolean }>();
  const strongest = new Map<string, number>();
  const weights = { "exact-key": 1, lexical: 0.45, ann: 0.55 };
  // At most one contribution from each channel per fact. Sum them; taking
  // the maximum silently discards evidence shared by two retrieval routes.
  for (const [source, list] of bySource) {
    const ordered = [...list.values()];
    if (strategy === "rrf")
      ordered.sort(
        (a, b) =>
          b.score - a.score || a.factKey.localeCompare(b.factKey) || b.revision - a.revision,
      );
    for (const [i, candidate] of ordered.entries()) {
      const key = factKeyOf(candidate);
      const exact = source === "exact-key";
      const contribution =
        (exact ? 1 : 0) +
        (strategy === "rrf"
          ? 1 / (61 + i)
          : weights[source] * Math.max(0, Math.min(1, candidate.score)));
      const current = merged.get(key);
      const score = (current?.score ?? 0) + contribution;
      if (!current || contribution > (strongest.get(key) ?? 0)) {
        strongest.set(key, contribution);
        merged.set(key, { ...candidate, score, exact: exact || !!current?.exact });
      } else {
        current.score = score;
        current.exact ||= exact;
      }
    }
  }
  return Array.from(merged.values()).sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      b.score - a.score ||
      a.factKey.localeCompare(b.factKey) ||
      b.revision - a.revision,
  );
}

export async function retrieve(request: RetrievalRequest): Promise<RetrievalResponse> {
  const config = retrievalConfig();
  const mode = request.mode ?? config.mode;
  const merge = request.merge ?? config.merge;
  const limit = Math.max(1, Math.min(64, request.limit ?? 8));
  const timeoutMs = request.timeoutMs ?? config.timeoutMs;
  const nowMs = Date.parse(request.now ?? new Date().toISOString());
  const diagnostics: RetrievalResponse["diagnostics"] = {
    rows: request.rows.length,
    authorizedChunks: 0,
    lexicalCandidates: 0,
    exactKeyCandidates: 0,
    annCandidates: 0,
    backlog: request.backlog,
  };
  const scoped = request.rows.filter(
    (row) => row.owner === request.owner && row.agentId === request.agentId,
  );
  const latest = winners(scoped, nowMs);
  const active = scoped.filter((row) => {
    const current = latest.get(row.factKey);
    return (
      current &&
      row.revision === current.revision &&
      isCurrent(current, nowMs) &&
      isCurrent(row, nowMs)
    );
  });
  const indexed = new Map(active.map((row) => [chunkKey(row), row]));
  const excluded = new Map(
    scoped.filter((r) => !indexed.has(chunkKey(r))).map((row) => [chunkKey(row), row]),
  );
  // Superseded versions never reach the rankers. Account for them here as
  // well as at post-search validation, once per scoped fact revision.
  const rejected = new Set([...excluded.values()].map(factKeyOf));
  diagnostics.authorizedChunks = indexed.size;

  let effectiveMode: RetrievalMode = mode;
  let degraded = false;
  let degradedReason: string | undefined;
  let incomplete = false;
  let scopeViolations = 0;
  let annCandidates: RetrievalCandidate[] = [];

  const fallback = (reason: string) => {
    degraded = true;
    degradedReason = reason;
    incomplete = true;
    effectiveMode = config.degradeMode;
    request.onDiagnostic?.({ event: "retrieval-degraded", reason, mode });
  };

  if (request.backlog !== undefined && request.backlog > config.backlogMax) {
    fallback(`index backlog ${request.backlog} exceeds ${config.backlogMax}`);
  }

  const lexical = lexicalCandidates(request.query, active);
  const exactKey = exactKeyCandidates(request.query, active);
  diagnostics.lexicalCandidates = lexical.length;
  diagnostics.exactKeyCandidates = exactKey.length;

  const wantsAnn =
    !degraded &&
    (effectiveMode === "ann" || effectiveMode === "hybrid" || effectiveMode === "exact");
  if (wantsAnn) {
    if (!request.ann) {
      fallback("ANN backend not configured");
    } else {
      const started = performance.now();
      try {
        const allowedIds = Array.from(indexed.keys());
        const response = await request.ann.search({
          query: request.query.slice(0, 800),
          allowedIds,
          k: Math.max(64, limit * 8),
          timeoutMs,
          exact: effectiveMode === "exact",
        });
        diagnostics.annMs = Math.round((performance.now() - started) * 1000) / 1000;
        const allowed = new Set(allowedIds);
        for (const item of response) {
          if (!allowed.has(String(item.chunkId))) {
            const stale = excluded.get(String(item.chunkId));
            if (stale) rejected.add(factKeyOf(stale));
            else scopeViolations++;
            continue;
          }
          if (!Number.isFinite(item.score)) continue;
          annCandidates.push({
            factKey: "",
            revision: 0,
            chunkId: String(item.chunkId),
            score: item.score,
            source: "ann",
          });
        }
        // Resolve ANN chunk ids back to rows; unknown ids are ignored.
        const byChunk = indexed;
        annCandidates = annCandidates.flatMap((candidate) => {
          const row = candidate.chunkId ? byChunk.get(candidate.chunkId) : undefined;
          return row
            ? [
                {
                  factKey: row.factKey,
                  revision: row.revision,
                  chunkId: candidate.chunkId,
                  score: candidate.score,
                  source: "ann" as const,
                },
              ]
            : [];
        });
        diagnostics.annCandidates = annCandidates.length;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fallback(`ANN search failed: ${message.slice(0, 160)}`);
      }
    }
  }

  const candidates =
    effectiveMode === "lexical" || degraded
      ? [...exactKey, ...lexical]
      : [...exactKey, ...lexical, ...annCandidates];
  const merged = mergeCandidates(candidates, merge);

  // Read-time verification against current scoped rows: revision, status,
  // dependency blocking and validity window all come from the database row.
  const refreshed =
    request.recheck && merged.length
      ? await request.recheck([...new Set(merged.map((r) => r.factKey))])
      : scoped;
  const checkedAt = request.now ? nowMs : Date.now();
  const verified =
    refreshed === scoped
      ? scoped
      : refreshed.filter((r) => {
          if (r.owner === request.owner && r.agentId === request.agentId) return true;
          scopeViolations++;
          return false;
        });
  const currentByFact = winners(verified, checkedAt);
  const currentChunks =
    verified === scoped ? indexed : new Map(verified.map((r) => [chunkKey(r), r]));
  let changed = false;
  const requiresIdentifier =
    [...request.query.normalize("NFKC").matchAll(BUSINESS_ID)].length > 0 ||
    [...request.query.normalize("NFKC").matchAll(EMAIL)].length > 0;
  const results: RetrievalResult[] = [];
  for (const item of merged) {
    const current = currentByFact.get(item.factKey);
    const evidence = item.chunkId ? currentChunks.get(item.chunkId) : current;
    const original = item.chunkId ? indexed.get(item.chunkId) : latest.get(item.factKey);
    if (
      !current ||
      current.revision !== item.revision ||
      !isCurrent(current, checkedAt) ||
      !evidence ||
      !original ||
      original.text !== evidence.text ||
      !isCurrent(evidence, checkedAt) ||
      evidence.owner !== request.owner ||
      evidence.agentId !== request.agentId ||
      evidence.factKey !== item.factKey ||
      evidence.revision !== item.revision
    ) {
      rejected.add(factKeyOf(item));
      changed = true;
      continue;
    }
    if (requiresIdentifier && item.source !== "exact-key") continue;
    results.push({
      factKey: item.factKey,
      revision: item.revision,
      chunkId: item.chunkId,
      score: Math.round(item.score * 1e6) / 1e6,
      source: item.source,
      text: evidence.text,
    });
    if (results.length >= limit) break;
  }
  if (changed) incomplete = true;
  const actionsPaused = results.length === 0 || scopeViolations > 0 || changed;
  return {
    mode,
    effectiveMode,
    merge,
    degraded,
    degradedReason,
    incomplete,
    actionsPaused,
    results,
    staleDropped: rejected.size,
    scopeViolations,
    diagnostics,
  };
}

export function sidecarAnnBackend(url: string, timeoutMs = 3500): AnnBackend {
  return {
    async search(input) {
      const response = await internalJson<{
        results?: { chunkId: string; score: number }[];
      }>(url, "/v1/memory/ann/search", {
        traceId: randomUUID(),
        spiffeId: runtimeSpiffeId(),
        timeoutMs: Math.max(100, Math.min(timeoutMs, input.timeoutMs)),
        body: {
          query: input.query,
          allowed: input.allowedIds,
          k: input.k,
          exact: Boolean(input.exact),
        },
      });
      if (response.status !== 200) throw new Error(`ANN service status ${response.status}`);
      if (!Array.isArray(response.body.results)) throw new Error("Invalid ANN response");
      return response.body.results;
    },
  };
}
