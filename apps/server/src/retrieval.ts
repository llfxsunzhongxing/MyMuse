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

const BUSINESS_ID = /\b[A-Z]{2}-\d{4}-\d{5}\b/g;
const EMAIL = /[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}/gi;
const KEY_TOKEN = /\b[\p{Script=Han}A-Za-z0-9_.:-]{2,80}\b/gu;

export function chunkKey(row: Pick<RetrievalRow, "factKey" | "revision" | "chunkNo" | "chunkId">) {
  return row.chunkId ?? `${row.factKey}#${row.revision}#${row.chunkNo ?? 0}`;
}

function factKeyOf(row: Pick<RetrievalRow, "factKey" | "revision">) {
  return `${row.factKey}#${row.revision}`;
}

function isCurrent(row: RetrievalRow, nowMs: number) {
  if (row.status !== "active" || !row.usable) return false;
  if (row.blockedBy?.length) return false;
  if (row.validFrom && Date.parse(row.validFrom) > nowMs) return false;
  if (row.validUntil && Date.parse(row.validUntil) <= nowMs) return false;
  return true;
}

export function exactKeyCandidates(query: string, rows: RetrievalRow[]): RetrievalCandidate[] {
  const lowered = query.normalize("NFKC").toLowerCase();
  const exactTokens = new Set<string>();
  for (const match of query.matchAll(BUSINESS_ID)) exactTokens.add(match[0].toLowerCase());
  for (const match of query.matchAll(EMAIL)) exactTokens.add(match[0].toLowerCase());
  if (/[\p{Script=Han}]{2,20}[:：]/u.test(query)) {
    for (const match of query.matchAll(KEY_TOKEN)) {
      const token = match[0].toLowerCase();
      if (token.includes(":") || token.includes("：")) exactTokens.add(token.replace("：", ":"));
    }
  }
  if (!exactTokens.size) return [];
  const out: RetrievalCandidate[] = [];
  for (const row of rows) {
    const text = row.text.normalize("NFKC").toLowerCase();
    const key = row.factKey.normalize("NFKC").toLowerCase();
    for (const token of exactTokens) {
      if (text.includes(token) || key === token || key.endsWith(`:${token}`)) {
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
  const max = Math.max(...matched.map((item) => item.score)) || 1;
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
): { factKey: string; revision: number; chunkId?: string; score: number; source: RetrievalCandidate["source"] }[] {
  type Entry = {
    factKey: string;
    revision: number;
    chunkId?: string;
    score: number;
    source: RetrievalCandidate["source"];
    exact: boolean;
  };
  const bySource = new Map<RetrievalCandidate["source"], RetrievalCandidate[]>();
  for (const candidate of candidates) {
    const list = bySource.get(candidate.source) ?? [];
    list.push(candidate);
    bySource.set(candidate.source, list);
  }
  const merged = new Map<string, Entry>();
  const upsert = (candidate: RetrievalCandidate, score: number, exact: boolean) => {
    const key = `${candidate.factKey}#${candidate.revision}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, {
        factKey: candidate.factKey,
        revision: candidate.revision,
        chunkId: candidate.chunkId,
        score,
        source: candidate.source,
        exact,
      });
      return;
    }
    if (score > current.score) {
      current.score = score;
      current.chunkId = candidate.chunkId ?? current.chunkId;
      current.source = candidate.source;
    }
    current.exact = current.exact || exact;
  };
  if (strategy === "weighted") {
    const weights: Record<RetrievalCandidate["source"], number> = {
      "exact-key": 1,
      lexical: 0.45,
      ann: 0.55,
    };
    for (const candidate of candidates) {
      const exact = candidate.source === "exact-key";
      const base = weights[candidate.source] * candidate.score;
      upsert(candidate, exact ? 1 + base : base, exact);
    }
  } else {
    for (const [source, list] of bySource) {
      const ordered = [...list].sort(
        (a, b) => b.score - a.score || a.factKey.localeCompare(b.factKey) || a.revision - b.revision,
      );
      const seen = new Set<string>();
      let rank = 0;
      for (const candidate of ordered) {
        const key = `${candidate.factKey}#${candidate.revision}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rank++;
        const exact = source === "exact-key";
        upsert(candidate, (exact ? 1 : 0) + 1 / (60 + rank), exact);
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
  diagnostics.authorizedChunks = new Set(scoped.map(chunkKey)).size;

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

  const lexical = lexicalCandidates(request.query, scoped);
  const exactKey = exactKeyCandidates(request.query, scoped);
  diagnostics.lexicalCandidates = lexical.length;
  diagnostics.exactKeyCandidates = exactKey.length;

  const wantsAnn =
    !degraded && (effectiveMode === "ann" || effectiveMode === "hybrid" || effectiveMode === "exact");
  if (wantsAnn) {
    if (!request.ann) {
      fallback("ANN backend not configured");
    } else {
      const started = performance.now();
      try {
        const allowedIds = Array.from(new Set(scoped.map(chunkKey)));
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
            scopeViolations++;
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
        const byChunk = new Map(scoped.map((row) => [chunkKey(row), row]));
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
  const currentByFact = new Map<string, RetrievalRow>();
  for (const row of scoped) {
    if (isCurrent(row, nowMs)) {
      const existing = currentByFact.get(row.factKey);
      if (!existing || row.revision > existing.revision) currentByFact.set(row.factKey, row);
    }
  }
  let staleDropped = 0;
  const results: RetrievalResult[] = [];
  for (const item of merged) {
    const current = currentByFact.get(item.factKey);
    if (!current || current.revision !== item.revision) {
      staleDropped++;
      continue;
    }
    results.push({
      factKey: item.factKey,
      revision: item.revision,
      chunkId: item.chunkId,
      score: Math.round(item.score * 1e6) / 1e6,
      source: item.source,
      text: current.text,
    });
    if (results.length >= limit) break;
  }
  const actionsPaused = results.length === 0 || scopeViolations > 0;
  return {
    mode,
    effectiveMode,
    merge,
    degraded,
    degradedReason,
    incomplete,
    actionsPaused,
    results,
    staleDropped,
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
