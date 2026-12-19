// End-to-end check of the optional sidecar ANN endpoint and the Node retrieval
// switch against a real BGE IVF index built from the 10k scale corpus.
// Requires the sidecar to be running with MYMUSE_ANN_INDEX pointing at the
// saved real index. Uses embedded PGlite for the suggest() switch check.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createStore } from "../../apps/server/src/db.ts";
import { processOutbox } from "../../apps/server/src/memory-projection.ts";
import { remember } from "../../apps/server/src/personal.ts";
import {
  retrieve,
  sidecarAnnBackend,
  type RetrievalRow,
} from "../../apps/server/src/retrieval.ts";
import { suggest } from "../../apps/server/src/suggest.ts";

if (!process.env.DATABASE_URL) process.env.MYMUSE_EMBEDDED_DB = "true";

type Args = Record<string, string | boolean>;
function parseArgs(): Args {
  const args: Args = {};
  for (let i = 2; i < process.argv.length; i++) {
    const item = process.argv[i];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = process.argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else args[key] = true;
  }
  return args;
}
const args = parseArgs();
const str = (name: string, fallback: string) =>
  typeof args[name] === "string" ? (args[name] as string) : fallback;
const url = str("url", "http://127.0.0.1:8799");
const root = str("root", "D:/MyMuse-work/memory-scale-b");
const indexDir = str("index-dir", resolve(root, "index/cap10k"));
const corpusDir = str("corpus-dir", resolve(root, "corpus"));
const output = resolve(str("output", resolve(root, "reports/sidecar-e2e.json")));

type Chunk = {
  chunkId: number;
  text: string;
  facts: { owner: string; agentId: string; factKey: string; revision: number; chunkNo: number }[];
};
type Query = {
  id: string;
  category: string;
  query: string;
  owner: string;
  agentId: string;
  answerable: boolean;
  allowedVersions: { key: string; revision: number }[];
};

async function readJsonl<T>(path: string): Promise<T[]> {
  const raw = await readFile(path, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

function post(path: string, body: unknown, timeoutMs = 30000) {
  return fetch(new URL(path, url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function main() {
  const started = performance.now();
  const checks: Record<string, unknown> = {};
  const health = await fetch(new URL("/health", url));
  checks.health = { status: health.status, body: await health.json() };

  const chunks = await readJsonl<Chunk>(resolve(indexDir, "chunks.jsonl"));
  const queryFile = resolve(corpusDir, "queries-capacity-10000-s20261219.jsonl");
  const queries = await readJsonl<Query>(queryFile);
  const query =
    queries.find((item) => item.answerable && item.id === "q-tail-0001") ??
    queries.find((item) => item.answerable && item.category === "long-tail") ??
    queries.find((item) => item.answerable);
  if (!query) throw new Error("no answerable query found");
  const allowedKeys = new Set(query.allowedVersions.map((item) => `${item.key}#${item.revision}`));
  const rows: RetrievalRow[] = [];
  const expectedChunks = new Set<string>();
  for (const chunk of chunks) {
    const fact = chunk.facts[0];
    if (!fact || fact.owner !== query.owner || fact.agentId !== query.agentId) continue;
    const key = `${fact.factKey}#${fact.revision}`;
    if (allowedKeys.has(key)) expectedChunks.add(String(chunk.chunkId));
    rows.push({
      owner: fact.owner,
      agentId: fact.agentId,
      factKey: fact.factKey,
      revision: fact.revision,
      text: chunk.text,
      status: "active",
      usable: true,
      chunkId: String(chunk.chunkId),
    });
  }
  const allowedIds = Array.from(new Set(rows.map((row) => row.chunkId!)));

  // 1. Direct sidecar endpoint with full scope and a narrowed scope.
  const direct = await post("/v1/memory/ann/search", {
    query: query.query,
    allowed: allowedIds,
    k: 10,
  });
  const directBody = (await direct.json()) as {
    results?: { chunkId: string; score: number }[];
    rows?: number;
    active?: number;
    exact?: boolean;
  };
  const directIds = (directBody.results ?? []).map((item) => item.chunkId);
  checks.direct = {
    status: direct.status,
    rows: directBody.rows,
    active: directBody.active,
    top: directBody.results?.slice(0, 3),
    hitsAllowedVersion: directIds.some((id) => expectedChunks.has(id)),
    allAuthorized: directIds.every((id) => allowedIds.includes(id)),
  };

  const narrowed = allowedIds.slice(0, Math.max(10, Math.floor(allowedIds.length / 4)));
  const narrowedResponse = await post("/v1/memory/ann/search", {
    query: query.query,
    allowed: narrowed,
    k: 10,
  });
  const narrowedBody = (await narrowedResponse.json()) as {
    results?: { chunkId: string }[];
  };
  checks.narrowedScope = {
    status: narrowedResponse.status,
    rows: narrowed.length,
    results: narrowedBody.results?.length ?? 0,
    leaked: (narrowedBody.results ?? []).some((item) => !narrowed.includes(item.chunkId)),
  };

  // 2. Node retrieval switch: hybrid and exact through the real HTTP backend.
  const backend = sidecarAnnBackend(url, 15000);
  const hybrid = await retrieve({
    owner: query.owner,
    agentId: query.agentId,
    query: query.query,
    rows,
    mode: "hybrid",
    ann: backend,
    timeoutMs: 15000,
  });
  checks.hybrid = {
    degraded: hybrid.degraded,
    effectiveMode: hybrid.effectiveMode,
    annCandidates: hybrid.diagnostics.annCandidates,
    annMs: hybrid.diagnostics.annMs,
    results: hybrid.results.slice(0, 3).map((item) => ({
      factKey: item.factKey,
      source: item.source,
      score: item.score,
    })),
    hitExpectedFact: hybrid.results.some(
      (item) => `${item.factKey}#${item.revision}` === `${query.allowedVersions[0]?.key}#${query.allowedVersions[0]?.revision}`,
    ),
    scopeViolations: hybrid.scopeViolations,
    actionsPaused: hybrid.actionsPaused,
  };
  const exact = await retrieve({
    owner: query.owner,
    agentId: query.agentId,
    query: query.query,
    rows,
    mode: "exact",
    ann: backend,
    timeoutMs: 15000,
  });
  checks.exact = {
    degraded: exact.degraded,
    annCandidates: exact.diagnostics.annCandidates,
    results: exact.results.length,
    topSource: exact.results[0]?.source,
  };

  // 3. Failure degradation over real HTTP: closed port must fall back safely.
  const unreachable = await retrieve({
    owner: query.owner,
    agentId: query.agentId,
    query: query.query,
    rows,
    mode: "hybrid",
    ann: sidecarAnnBackend("http://127.0.0.1:1", 500),
    timeoutMs: 500,
  });
  checks.unreachable = {
    degraded: unreachable.degraded,
    effectiveMode: unreachable.effectiveMode,
    incomplete: unreachable.incomplete,
    reason: unreachable.degradedReason,
    results: unreachable.results.length,
  };

  // 3b. Corrupted index sidecar (optional second instance) must fail closed.
  const corruptUrl = str("corrupt-url", "");
  if (corruptUrl) {
    const corruptResponse = await fetch(new URL("/v1/memory/ann/search", corruptUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query.query, allowed: allowedIds.slice(0, 10), k: 5 }),
      signal: AbortSignal.timeout(15000),
    });
    const corruptText = await corruptResponse.text();
    const corruptRetrieval = await retrieve({
      owner: query.owner,
      agentId: query.agentId,
      query: query.query,
      rows,
      mode: "hybrid",
      ann: sidecarAnnBackend(corruptUrl, 15000),
      timeoutMs: 15000,
    });
    checks.corruptIndex = {
      status: corruptResponse.status,
      body: corruptText.slice(0, 160),
      degraded: corruptRetrieval.degraded,
      effectiveMode: corruptRetrieval.effectiveMode,
      reason: corruptRetrieval.degradedReason,
      results: corruptRetrieval.results.length,
    };
  }

  // 4. suggest() switch with MYMUSE_RETRIEVAL_BACKEND enabled and disabled.
  const db = await createStore();
  try {
    const owner = "sidecar-e2e";
    await remember(db, owner, { key: "住址", value: "海星路12号", expected: 0 });
    await remember(db, owner, { key: "计划", value: "周末骑行", expected: 1 });
    await processOutbox(db, owner, "default");
    const previous = {
      backend: process.env.MYMUSE_RETRIEVAL_BACKEND,
      disabled: process.env.MYMUSE_RETRIEVAL_DISABLED,
    };
    process.env.MYMUSE_RETRIEVAL_BACKEND = "hybrid";
    delete process.env.MYMUSE_RETRIEVAL_DISABLED;
    const enabled = await suggest(db, owner, { agentId: "default", text: "住址是什么" }, url);
    delete process.env.MYMUSE_RETRIEVAL_BACKEND;
    process.env.MYMUSE_RETRIEVAL_DISABLED = "true";
    process.env.MYMUSE_RETRIEVAL_BACKEND = "hybrid";
    const disabled = await suggest(db, owner, { agentId: "default", text: "住址是什么" }, url);
    if (previous.backend === undefined) delete process.env.MYMUSE_RETRIEVAL_BACKEND;
    else process.env.MYMUSE_RETRIEVAL_BACKEND = previous.backend;
    if (previous.disabled === undefined) delete process.env.MYMUSE_RETRIEVAL_DISABLED;
    else process.env.MYMUSE_RETRIEVAL_DISABLED = previous.disabled;
    checks.suggest = {
      enabled: enabled.retrieval,
      enabledRelated: enabled.related.slice(0, 3),
      disabledHasSummary: Boolean(disabled.retrieval),
      disabledRelated: disabled.related.slice(0, 3),
    };
  } finally {
    await db.close();
  }

  const passed =
    checks.health &&
    (checks.direct as { status: number }).status === 200 &&
    (checks.direct as { hitsAllowedVersion: boolean }).hitsAllowedVersion &&
    (checks.direct as { allAuthorized: boolean }).allAuthorized &&
    (checks.narrowedScope as { leaked: boolean }).leaked === false &&
    (checks.hybrid as { degraded: boolean }).degraded === false &&
    (checks.hybrid as { scopeViolations: number }).scopeViolations === 0 &&
    (checks.exact as { degraded: boolean }).degraded === false &&
    (checks.unreachable as { degraded: boolean }).degraded === true &&
    (!corruptUrl ||
      ((checks.corruptIndex as { status: number }).status === 503 &&
        (checks.corruptIndex as { degraded: boolean }).degraded === true)) &&
    (checks.suggest as { enabled: { effectiveMode?: string } | undefined }).enabled?.effectiveMode === "hybrid" &&
    (checks.suggest as { disabledHasSummary: boolean }).disabledHasSummary === false;

  const report = {
    url,
    query: { id: query.id, category: query.category, text: query.query },
    rows: rows.length,
    checks,
    passed,
    elapsedMs: Math.round(performance.now() - started),
  };
  await import("node:fs/promises").then(({ mkdir, writeFile }) =>
    mkdir(resolve(output, ".."), { recursive: true }).then(() =>
      writeFile(output, JSON.stringify(report, null, 2), "utf8"),
    ),
  );
  console.log(JSON.stringify({ output, passed, elapsedMs: report.elapsedMs, checks }, null, 2));
  if (!passed) process.exitCode = 1;
}

await main();
