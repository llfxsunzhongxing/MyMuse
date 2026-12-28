// Store-level concurrency, separate from pg-memory-live's real BGE/HTTP tests.
// Each run gets new owners and never deletes the contents of an existing scope.
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, writeFile } from "node:fs/promises";
import { freemem } from "node:os";
import { dirname, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { AppError } from "../../apps/server/src/errors.ts";
import { processOutbox, reconcileProjection } from "../../apps/server/src/memory-projection.ts";
import { coordinateMemoryWrite } from "../../apps/server/src/memory-write-queue.ts";
import {
  type AppendLocalFact,
  coordinateBackgroundMemory,
  remember,
  snapshot,
} from "../../apps/server/src/personal.ts";
import { pgEnabled } from "../../apps/server/src/pg-memory.ts";
import { type AnnBackend, type RetrievalRow, retrieve } from "../../apps/server/src/retrieval.ts";
import { failureRecorder } from "./load-failure.ts";
import {
  checkSpace,
  databaseDelta,
  databaseSample,
  type HotTask,
  sharedTask,
  tenantId,
  verifyScopeActions,
} from "./load-observe.ts";

if (pgEnabled()) {
  throw new Error(
    "The storage harness has no live embedding worker. Run via run_matrix.py or choose lexical probes.",
  );
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) process.env.MYMUSE_EMBEDDED_DB = "true";
else {
  const target = new URL(databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    target.hostname !== "127.0.0.1" ||
    !["55489", "25489"].includes(target.port) ||
    target.pathname !== "/mymuse_scale_b" ||
    target.username !== "mymuse_scale_b" ||
    target.search ||
    target.hash
  )
    throw Error("Expected isolated scale-B database");
}
const runId = "load-" + randomUUID() + "-";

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
const num = (name: string, fallback: number) => {
  const raw = args[name];
  const value = typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(value) ? value : fallback;
};
const str = (name: string, fallback: string) => {
  const raw = args[name];
  return typeof raw === "string" ? raw : fallback;
};
const list = (name: string, fallback: string) => str(name, fallback).split(",").filter(Boolean);

const PLAN = str("plan", "smoke");
const planPresets: Record<
  string,
  { warmupS: number; seconds: number; sampleMs: number; burstEveryS: number; burstS: number }
> = {
  smoke: { warmupS: 2, seconds: 15, sampleMs: 1000, burstEveryS: 0, burstS: 0 },
  "15m": { warmupS: 120, seconds: 900, sampleMs: 30000, burstEveryS: 0, burstS: 0 },
  "2h": { warmupS: 120, seconds: 7200, sampleMs: 30000, burstEveryS: 900, burstS: 60 },
  "8h": { warmupS: 120, seconds: 28800, sampleMs: 30000, burstEveryS: 0, burstS: 0 },
  "24h": { warmupS: 120, seconds: 86400, sampleMs: 30000, burstEveryS: 0, burstS: 0 },
};
const preset = planPresets[PLAN] ?? planPresets.smoke;
const warmupMs = num("warmup-s", preset.warmupS) * 1000;
const totalSeconds = num("total-seconds", 0);
const sampleMs = num("seconds", preset.seconds) * 1000;
const sampleIntervalMs = num("sample-ms", preset.sampleMs);
const scenarios = list("scenarios", "readHeavy,dailyMixed,writeHeavy,hotspot,multiTenant,longText");
const concurrencyLevels = list("concurrency", "1,4,8,16,32").map(Number).filter(Number.isFinite);
const rateLimit = num("rate", 0);
const annDelayMs = num("ann-delay-ms", 1);
// Only autonomous writes that compute their expected version at admission
// can use this comparison. The public API and hotspot CAS stay unchanged.
const coordinated = args["coordinate-writes"] === true;
const background = args["background-writes"] === true;
if ("background-writes" in args && (!background || !coordinated || !databaseUrl))
  throw Error("Use --background-writes with --coordinate-writes and isolated PostgreSQL");
if (
  "coordinate-writes" in args &&
  (!coordinated ||
    PLAN !== "smoke" ||
    scenarios.length !== 1 ||
    scenarios[0] !== "writeHeavy" ||
    totalSeconds ||
    rateLimit)
)
  throw Error("Use --coordinate-writes only for separate, unpaced writeHeavy runs");
// In stream mode only the parent process persists a complete result. Progress
// goes to stderr. Keep checking the dedicated fixture volume, independently
// of the drive on which a caller chooses to archive the small JSON report.
const fixtureReport = "D:/MyMuse-work/memory-scale-b/reports/load-harness.json";
const destination = str("output", fixtureReport);
const stream = destination === "-";
if (
  stream &&
  (process.platform !== "win32" || !databaseUrl || new URL(databaseUrl).port !== "25489")
)
  throw Error("Streaming requires the isolated Windows PostgreSQL fixture");
const output = resolve(stream ? fixtureReport : destination);
const progress = stream ? console.error : console.log;
const embeddedDataDir = str("data-dir", "");

const SCENARIOS: Record<
  string,
  { readRatio: number; hotspot?: boolean; tenants?: number; longText?: boolean }
> = {
  readHeavy: { readRatio: 0.95 },
  dailyMixed: { readRatio: 0.8 },
  writeHeavy: { readRatio: 0.5 },
  hotspot: { readRatio: 0.7, hotspot: true },
  multiTenant: { readRatio: 0.8, tenants: 4 },
  longText: { readRatio: 0.9, longText: true },
};

function pct(values: number[], q: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q - 1e-9))] * 1000) /
    1000
  );
}
function summarize(values: number[]) {
  return {
    count: values.length,
    meanMs: values.length
      ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 1000) / 1000
      : null,
    p50Ms: pct(values, 0.5),
    p95Ms: pct(values, 0.95),
    p99Ms: values.length >= 100 ? pct(values, 0.99) : null,
    maxMs: values.length
      ? Math.round(values.reduce((a, b) => Math.max(a, b), 0) * 1000) / 1000
      : null,
  };
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

async function rowsFor(
  db: Store,
  owner: string,
  agentId: string,
): Promise<{ rows: RetrievalRow[]; revision: number }> {
  const state = await snapshot(db, owner, agentId);
  const rows: RetrievalRow[] = state.facts
    .filter((fact) => fact.status === "active" && !fact.blocked?.length)
    .map((fact) => ({
      owner,
      agentId,
      factKey: fact.key,
      revision: fact.revision,
      text: [fact.key, fact.value, fact.nextStep].filter(Boolean).join(" "),
      status: fact.status,
      usable: true,
      validFrom: fact.from,
      validUntil: fact.until,
      blockedBy: fact.blocked,
      chunkId: `${fact.key}#${fact.revision}#0`,
    }));
  return { rows, revision: state.revision };
}

function mockAnn(delayMs: number, salt: number): AnnBackend {
  return {
    async search(input) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return input.allowedIds
        .map((chunkId) => {
          let hash = salt;
          const text = input.query + chunkId;
          for (let i = 0; i < text.length; i++)
            hash = (Math.imul(hash, 31) + text.charCodeAt(i)) >>> 0;
          return { chunkId, score: (hash % 10000) / 10000 };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, input.k);
    },
  };
}

const positions = ["head", "middle", "end", "boundary", "repeated"] as const;
function marker(index: number, tenant: number) {
  const position = positions[index % positions.length];
  return { position, query: `核对编号${position}-${tenant}-${index}-终` };
}

function longDocument(index: number, tenant: number, scenario: string) {
  const { position, query } = marker(index, tenant);
  const filler = "协作事项及记录在任何变更前均须由负责人核对原文并保留凭证。".repeat(32);
  const before =
    position === "head"
      ? 0
      : position === "middle"
        ? 280
        : position === "end"
          ? 590 - query.length
          : position === "boundary"
            ? 186 - `事实:${scenario}:${index} = `.length
            : 90;
  return (
    filler.slice(0, before) +
    query +
    (position === "repeated" ? filler.slice(0, 240) + query : "") +
    filler
  ).slice(0, 590);
}

async function seedScenario(
  db: Store,
  scenario: string,
  config: (typeof SCENARIOS)[string],
  level: number,
) {
  const tenants = config.tenants ?? 1;
  const scopes: { owner: string; agentId: string }[] = [];
  for (let t = 0; t < tenants; t++) {
    const owner = `${runId}${scenario}-c${level}-u${Math.floor(t / 2)}`;
    const agentId = t % 2 === 0 ? "default" : "work";
    scopes.push({ owner, agentId });
    if (config.hotspot)
      await db.put<HotTask>(owner, "tasks", {
        id: sharedTask,
        revision: 0,
        status: "running",
        agentId,
        change: "initial",
      });
    for (let i = 0; i < 18; i++) {
      const value = config.longText
        ? longDocument(i, t, scenario)
        : `第${i}项${scenario}记录 ${tenantId(t)} 编号 ${scenario.slice(0, 2).toUpperCase()}-2026-${String(10000 + i).slice(0, 5)}`;
      await remember(db, owner, {
        agentId,
        key: `事实:${scenario}:${i}`,
        value: value.slice(0, 590),
        expected: i,
        source: "load-harness",
      });
    }
    await processOutbox(db, owner, agentId, { maxEvents: 500 });
  }
  return scopes;
}

async function runLevel(
  db: Store,
  consumerDb: Store,
  scenario: string,
  config: (typeof SCENARIOS)[string],
  scopes: { owner: string; agentId: string }[],
  concurrency: number,
  durationMs: number,
) {
  const random = seeded(20261219 + concurrency + scenario.length * 977);
  const diagnostics = failureRecorder();
  const metrics = {
    requests: 0,
    reads: 0,
    writes: 0,
    statuses: { ok: 0, conflict409: 0, timeout: 0, serverError: 0, degraded: 0 } as Record<
      string,
      number
    >,
    readLatencies: [] as number[],
    writeLatencies: [] as number[],
    admittedWait: [] as number[],
    refreshTimes: [] as number[],
    commitTimes: [] as number[],
    failedStages: { admission: 0, refresh: 0, append: 0 },
    visibilityDelays: [] as number[],
    endToEnd: [] as number[],
    retries409: 0,
    taskAccepted: 0,
    taskAttempts: 0,
    factsAccepted: 0,
    staleRejected: 0,
    pausedReads: 0,
    lateReads: 0,
    lateWrites: 0,
    consumerErrors: 0,
    plannedVsCompleted: { maxQueueDelayMs: 0, maxLagMs: 0 },
    assertions: {
      leaks: 0,
      staleAdopted: 0,
      lostUpdates: 0,
      duplicateExternalWrites: null as number | null,
      scopedMismatch: 0,
      byPosition: Object.fromEntries(positions.map((x) => [x, { hits: 0, n: 0 }])),
      longTextHits: 0,
      longTextQueries: 0,
    },
    backlog: { max: 0, end: 0 },
  };
  const initialTask = config.hotspot
    ? await db.get<HotTask>(scopes[0].owner, "tasks", sharedTask)
    : null;
  if (config.hotspot && !initialTask) throw Error("missing hot task");
  let lastTask = initialTask;
  const freeBefore = await checkSpace(output);
  const previous = await databaseSample(consumerDb, !!databaseUrl);
  const lockSamples: number[] = [];
  const writeLog = new Map<
    string,
    { revision: number; value: string; owner: string; agentId: string; key: string }
  >();
  const pendingSince = new Map<string, number>();
  let consumerRunning = true;
  const pendingScopes = new Set<string>();
  const activeScopes = new Set<string>();
  // Real PostgreSQL can process independent scopes in parallel so multi-tenant
  // visibility no longer queues behind a single sequential consumer loop.
  // PGlite shares one embedded connection, so it stays single-worker.
  const consumerWorkers = databaseUrl ? num("consumer-workers", 4) : 1;
  let drainUntil = Infinity;
  const workers = Array.from({ length: consumerWorkers }, async () => {
    while (
      performance.now() < drainUntil &&
      (consumerRunning || pendingScopes.size || activeScopes.size)
    ) {
      const next = [...pendingScopes].find((scope) => !activeScopes.has(scope));
      if (!next) {
        if (!consumerRunning && activeScopes.size === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      pendingScopes.delete(next);
      activeScopes.add(next);
      const [owner, agentId] = next.split("|");
      const started = performance.now();
      try {
        while (performance.now() < drainUntil) {
          const drain = await processOutbox(consumerDb, owner, agentId, { maxEvents: 50 });
          metrics.consumerErrors += drain.failed;
          const left = await consumerDb.query<{ count: string | number }>(
            "SELECT count(*) AS count FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL AND next_attempt_at<=now()",
            [owner, agentId],
          );
          const remaining = Number(left.rows[0].count);
          metrics.backlog.max = Math.max(metrics.backlog.max, remaining);
          if (remaining > 0) {
            // Keep draining until the scope has no pending events; otherwise a
            // maxEvents cap would leave a tail waiting for the next write.
            if (!pendingSince.has(next)) pendingSince.set(next, performance.now());
            continue;
          }
          break;
        }
        const since = pendingSince.get(next);
        if (since !== undefined) {
          metrics.visibilityDelays.push(performance.now() - since);
          pendingSince.delete(next);
        }
      } catch (error) {
        diagnostics.record("consumer", error, performance.now() - started);
        metrics.consumerErrors++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        pendingScopes.add(next);
      } finally {
        activeScopes.delete(next);
      }
    }
  });
  const consumer = Promise.all(workers);

  const startedAt = new Date();
  const began = performance.now();
  const deadline = began + durationMs;
  let maxGapMs = 0;
  let lastSample = Date.now();
  const resources: {
    atMs: number;
    rssMiB: number;
    heapUsedMiB: number;
    pendingScopeCount: number;
  }[] = [];
  let reading: Promise<void> | undefined;
  const sampler = setInterval(() => {
    if (databaseUrl && !reading) {
      reading = databaseSample(consumerDb, true)
        .then((res) => {
          if (res) lockSamples.push(Number(res.blocked));
        })
        .catch(() => {
          metrics.consumerErrors++;
        })
        .finally(() => {
          reading = undefined;
        });
    }
    const usage = process.memoryUsage();
    maxGapMs = Math.max(maxGapMs, Date.now() - lastSample);
    lastSample = Date.now();
    resources.push({
      atMs: Math.round(performance.now() - began),
      rssMiB: Math.round((usage.rss / 1024 / 1024) * 10) / 10,
      heapUsedMiB: Math.round((usage.heapUsed / 1024 / 1024) * 10) / 10,
      pendingScopeCount: pendingSince.size,
    });
  }, sampleIntervalMs);

  async function oneRequest(index: number, plannedAt: number) {
    const started = performance.now();
    const lag = Math.max(0, started - plannedAt);
    metrics.plannedVsCompleted.maxQueueDelayMs = Math.max(
      metrics.plannedVsCompleted.maxQueueDelayMs,
      lag,
    );
    metrics.plannedVsCompleted.maxLagMs = Math.max(metrics.plannedVsCompleted.maxLagMs, lag);
    const isRead = random() < config.readRatio;
    try {
      const scope = scopes[Math.floor(random() * scopes.length)];
      if (isRead) {
        metrics.reads++;
        if (lag > 1000) metrics.lateReads++;
        const { rows, revision } = await rowsFor(db, scope.owner, scope.agentId);
        const target = rows[Math.floor(random() * rows.length)];
        const probe = config.longText
          ? marker(Math.floor(random() * 18), scopes.indexOf(scope))
          : undefined;
        const query = probe
          ? probe.query
          : target
            ? `${target.factKey.split(":").slice(1).join(" ")} ${target.text.slice(0, 24)}`
            : "记录";
        let verified = rows;
        const response = await retrieve({
          recheck: async () => {
            verified = (await rowsFor(db, scope.owner, scope.agentId)).rows;
            return verified;
          },
          owner: scope.owner,
          agentId: scope.agentId,
          query,
          rows,
          mode: "hybrid",
          ann: mockAnn(annDelayMs, revision + index),
        });
        const latency = performance.now() - started;
        metrics.readLatencies.push(latency);
        if (response.degraded) metrics.statuses.degraded++;
        metrics.staleRejected += response.staleDropped;
        if (response.actionsPaused) metrics.pausedReads++;
        for (const result of response.results) {
          const current = verified.find((row) => row.factKey === result.factKey);
          if (config.tenants && !result.text.includes(tenantId(scopes.indexOf(scope))))
            metrics.assertions.leaks++;
          if (!current || current.revision !== result.revision) metrics.assertions.staleAdopted++;
          if (
            current &&
            (current.text !== result.text ||
              current.owner !== scope.owner ||
              current.agentId !== scope.agentId)
          )
            metrics.assertions.leaks++;
          if (!current || current.owner !== scope.owner || current.agentId !== scope.agentId)
            metrics.assertions.scopedMismatch++;
        }
        if (response.scopeViolations > 0) metrics.assertions.leaks += response.scopeViolations;
        if (probe) {
          const group = metrics.assertions.byPosition[probe.position];
          group.n++;
          metrics.assertions.longTextQueries++;
          if (response.results.some((result) => result.text.includes(query))) {
            group.hits++;
            metrics.assertions.longTextHits++;
          }
        }
        metrics.statuses.ok++;
      } else {
        metrics.writes++;
        if (lag > 1000) metrics.lateWrites++;
        const writeTask = config.hotspot && random() < 0.5;
        if (writeTask) metrics.taskAttempts++;
        const key = config.hotspot ? "住址" : `写入:${scenario}:${index % 12}`;
        const value = config.hotspot
          ? `海星路${index % 97}号`
          : `${tenantId(scopes.indexOf(scope))}并发写入值${index}-${Math.floor(random() * 100000)}`;
        let ok = false;
        for (let attempt = 0; attempt < 2 && !ok; attempt++) {
          try {
            if (writeTask) {
              const prior = await db.get<HotTask>(scope.owner, "tasks", sharedTask);
              if (!prior) throw Error("hot task disappeared");
              const saved = await db.compareAndSwap<HotTask>(
                scope.owner,
                "tasks",
                sharedTask,
                { revision: prior.revision, status: "running", agentId: scope.agentId },
                { revision: prior.revision + 1, change: value },
              );
              if (!saved) throw new AppError("stale task revision", 409);
              metrics.taskAccepted++;
              if (!lastTask || lastTask.revision < saved.revision) lastTask = saved;
              ok = true;
              continue;
            }
            // Time admission separately from service. Include each attempt
            // (including CAS conflicts) without reclassifying the request.
            const waitingSince = performance.now();
            let phase: keyof typeof metrics.failedStages = "admission";
            // In the background variant, count the pool and transaction lock
            // as admission. Refresh through the very same checked-out client.
            // Time publication through COMMIT, not merely the callback return.
            let ready: number | undefined;
            const append = async (store: Store, save: AppendLocalFact) => {
              const before = performance.now();
              if (coordinated) metrics.admittedWait.push(before - waitingSince);
              phase = "refresh";
              const state = await snapshot(store, scope.owner, scope.agentId);
              ready = performance.now();
              metrics.refreshTimes.push(ready - before);
              phase = "append";
              return save({
                agentId: scope.agentId,
                key,
                value,
                expected: state.revision,
                source: "load-harness",
              });
            };
            const direct = () => append(db, (raw) => remember(db, scope.owner, raw));
            const pending = background
              ? coordinateBackgroundMemory(db, scope.owner, scope.agentId, append)
              : coordinated
                ? coordinateMemoryWrite(db, scope.owner, scope.agentId, direct)
                : direct();
            const written = await pending
              .finally(() => {
                if (ready !== undefined) metrics.commitTimes.push(performance.now() - ready);
              })
              .catch((error: unknown) => {
                if (!(error instanceof AppError && error.status === 409))
                  metrics.failedStages[phase]++;
                throw error;
              });
            metrics.factsAccepted++;
            ok = true;
            const logKey = `${scope.owner}|${scope.agentId}|${key}`;
            if ((writeLog.get(logKey)?.revision ?? -1) < written.revision)
              writeLog.set(logKey, {
                revision: written.revision,
                value,
                owner: scope.owner,
                agentId: scope.agentId,
                key,
              });
            const scopeKey = `${scope.owner}|${scope.agentId}`;
            if (!pendingSince.has(scopeKey)) pendingSince.set(scopeKey, performance.now());
            pendingScopes.add(scopeKey);
          } catch (error) {
            if (error instanceof AppError && error.status === 409) {
              if (attempt === 1) metrics.statuses.conflict409++;
              else metrics.retries409++;
            } else {
              throw error;
            }
          }
        }
        const latency = performance.now() - started;
        metrics.writeLatencies.push(latency);
        if (ok) {
          metrics.statuses.ok++;
        }
      }
    } catch (error) {
      diagnostics.record(isRead ? "read" : "write", error, performance.now() - started);
      if (
        (error as { code?: string } | null)?.code === "57014" ||
        (error as Error | null)?.name === "TimeoutError"
      )
        metrics.statuses.timeout++;
      else metrics.statuses.serverError++;
    } finally {
      const endToEnd = performance.now() - plannedAt;
      metrics.endToEnd.push(endToEnd);
      metrics.plannedVsCompleted.maxLagMs = Math.max(metrics.plannedVsCompleted.maxLagMs, endToEnd);
      metrics.requests++;
    }
  }

  const appendStats = {
    success: 0,
    slow: 0,
    peakMs: {
      precheck: 0,
      checkoutAndBegin: 0,
      insert: 0,
      projectionAndOutbox: 0,
      commitAndNotify: 0,
    },
    loopDelayMaxMs: 0,
    freeMiBMin: Math.floor(freemem() / 2 ** 20),
  };
  const peak = appendStats.peakMs;
  const appendPhases = Object.keys(peak) as Array<keyof typeof peak>;
  const onWrite = (message: unknown) => {
    const record = message as typeof peak;
    let total = 0;
    for (const name of appendPhases) {
      peak[name] = Math.max(peak[name], Math.ceil(record[name]));
      total += record[name];
    }
    appendStats.success++;
    if (total >= 250) appendStats.slow++;
  };
  const timer = monitorEventLoopDelay({ resolution: 50 });
  const host = setInterval(() => {
    appendStats.freeMiBMin = Math.min(appendStats.freeMiBMin, Math.floor(freemem() / 2 ** 20));
  }, 1000);
  const events = channel("mymuse.memory.append");
  const commits: number[] = [];
  const commitTime = channel("mymuse.background.pg.commit");
  const measureCommit = (ms: unknown) => {
    if (typeof ms === "number") commits.push(ms);
  };
  const trackCommit = process.env.MYMUSE_BENCH_COMMIT_TIMES === "true";
  if (trackCommit) commitTime.subscribe(measureCommit);
  events.subscribe(onWrite);
  timer.enable();
  const arrivals =
    rateLimit > 0 && !preset.burstEveryS ? Math.ceil((rateLimit * durationMs) / 1000) : undefined;
  let arrivalOverflow = false;
  try {
    if (rateLimit > 0) {
      const interval = 1000 / rateLimit;
      let planned = began;
      let inFlight = 0;
      let index = 0;
      const waiters: (() => void)[] = [];
      while (arrivals === undefined ? planned < deadline : index < arrivals) {
        while (inFlight >= concurrency) await new Promise<void>((resolve) => waiters.push(resolve));
        if (performance.now() >= planned + 30000) {
          arrivalOverflow = true;
          break;
        }
        const now = performance.now();
        if (planned > now) await new Promise((resolve) => setTimeout(resolve, planned - now));
        const due = planned;
        const seconds = (due - began) / 1000;
        const burst =
          preset.burstEveryS &&
          seconds >= preset.burstEveryS &&
          seconds % preset.burstEveryS < preset.burstS;
        planned =
          arrivals === undefined
            ? planned + (burst ? interval / 1.5 : interval)
            : began + ((index + 1) * 1000) / rateLimit;
        inFlight++;
        void oneRequest(index++, due).finally(() => {
          inFlight--;
          waiters.shift()?.();
        });
      }
      while (inFlight > 0) await new Promise((resolve) => setTimeout(resolve, 10));
    } else {
      await Promise.all(
        Array.from({ length: concurrency }, async (_, worker) => {
          let index = worker;
          while (performance.now() < deadline) {
            await oneRequest(index, performance.now());
            index += concurrency;
          }
        }),
      );
    }
  } finally {
    if (trackCommit) commitTime.unsubscribe(measureCommit);
    events.unsubscribe(onWrite);
    clearInterval(host);
    timer.disable();
    appendStats.loopDelayMaxMs = Math.ceil(timer.max / 1e6);
  }
  // Drain consumer and verify latest accepted values survived concurrency.
  const sampledMs = performance.now() - began;
  const drainDeadline = performance.now() + 5000;
  drainUntil = drainDeadline + 30000;
  while (performance.now() < drainDeadline) {
    if (pendingScopes.size === 0) {
      const pending = await db.query<{ count: string | number }>(
        "SELECT count(*) AS count FROM memory_outbox WHERE processed_at IS NULL AND NOT (operation IN ('scheduled','boundary') AND attempts=0 AND next_attempt_at>now()) AND owner LIKE $1",
        [runId + "%"],
      );
      if (Number(pending.rows[0].count) === 0) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  consumerRunning = false;
  await consumer;
  clearInterval(sampler);
  await reading;
  const after = await databaseSample(consumerDb, !!databaseUrl);
  const freeAfter = await checkSpace(output);
  const database = databaseDelta(
    previous,
    after,
    metrics.taskAccepted + metrics.factsAccepted,
    lockSamples,
  );
  if (initialTask) {
    const now = await db.get<HotTask>(scopes[0].owner, "tasks", sharedTask);
    if (
      !now ||
      now.revision - initialTask.revision !== metrics.taskAccepted ||
      lastTask?.revision !== now.revision ||
      lastTask.change !== now.change
    )
      metrics.assertions.lostUpdates++;
  }
  // Verify each scope/key's final fact equals the highest accepted revision.
  const latestByKey = new Map<
    string,
    { revision: number; value: string; owner: string; agentId: string; key: string }
  >();
  for (const entry of writeLog.values()) {
    const logKey = `${entry.owner}|${entry.agentId}|${entry.key}`;
    const existing = latestByKey.get(logKey);
    if (!existing || entry.revision > existing.revision) latestByKey.set(logKey, entry);
  }
  for (const entry of latestByKey.values()) {
    const state = await snapshot(db, entry.owner, entry.agentId);
    const fact = state.facts.find((item) => item.key === entry.key);
    if (!fact || fact.value !== entry.value || fact.revision !== entry.revision) {
      metrics.assertions.lostUpdates++;
    }
  }
  const backlogRows = await db.query<{ count: string | number }>(
    "SELECT count(*) AS count FROM memory_outbox WHERE processed_at IS NULL AND NOT (operation IN ('scheduled','boundary') AND attempts=0 AND next_attempt_at>now()) AND owner LIKE $1",
    [runId + "%"],
  );
  metrics.backlog.end = Number(backlogRows.rows[0].count);
  const execution = config.tenants
    ? await verifyScopeActions(db, scopes, randomUUID(), rowsFor)
    : null;
  if (execution) metrics.assertions.duplicateExternalWrites = execution.duplicates;
  return {
    concurrency,
    startedAt,
    scheduled: arrivals ?? metrics.requests,
    arrivalOverflow,
    freeBefore,
    freeAfter,
    database,
    execution,
    taskAccepted: metrics.taskAccepted,
    taskAttempts: metrics.taskAttempts,
    factsAccepted: metrics.factsAccepted,
    staleRejected: metrics.staleRejected,
    pausedReads: metrics.pausedReads,
    lateReads: metrics.lateReads,
    lateWrites: metrics.lateWrites,
    sampledMs: Math.round(sampledMs),
    finishedAt: new Date(),
    maxGapMs,
    retries409: metrics.retries409,
    consumerErrors: metrics.consumerErrors,
    plannedToFinish: summarize(metrics.endToEnd),
    durationMs: Math.round(durationMs),
    throughputPerSecond: Math.round((metrics.requests / (sampledMs / 1000)) * 100) / 100,
    requests: metrics.requests,
    reads: metrics.reads,
    writes: metrics.writes,
    statuses: metrics.statuses,
    readLatency: summarize(metrics.readLatencies),
    writeLatency: summarize(metrics.writeLatencies),
    writePhases: {
      admittedWait: summarize(metrics.admittedWait),
      refresh: summarize(metrics.refreshTimes),
      append: summarize(metrics.commitTimes),
      failures: metrics.failedStages,
      appendStats,
      ...(trackCommit
        ? {
            postgresCommit: summarize(commits),
            grouping: process.env.MYMUSE_PG_GROUP_WRITES !== "false",
            packedSavepoints:
              process.env.MYMUSE_PG_GROUP_WRITES !== "false" &&
              process.env.MYMUSE_PG_PACK_SAVEPOINTS !== "false",
          }
        : {}),
    },
    scopeDrainDelay: summarize(metrics.visibilityDelays),
    failureSummary: diagnostics.summary(),
    plannedVsCompleted: metrics.plannedVsCompleted,
    assertions: metrics.assertions,
    backlog: metrics.backlog,
    resources: {
      samples: resources.length,
      history: resources,
      rssMiB: {
        min: resources.length ? Math.min(...resources.map((r) => r.rssMiB)) : null,
        max: resources.length ? Math.max(...resources.map((r) => r.rssMiB)) : null,
        last: resources.at(-1)?.rssMiB ?? null,
      },
      heapUsedMiB: {
        max: resources.length ? Math.max(...resources.map((r) => r.heapUsedMiB)) : null,
        last: resources.at(-1)?.heapUsedMiB ?? null,
      },
    },
  };
}

type Level = Awaited<ReturnType<typeof runLevel>>;
function failed(l: Level) {
  return (
    !l.requests ||
    l.arrivalOverflow ||
    l.requests !== l.scheduled ||
    l.statuses.serverError ||
    l.statuses.timeout ||
    l.statuses.degraded ||
    l.backlog.end ||
    l.consumerErrors ||
    l.database?.deadlocks ||
    l.assertions.leaks ||
    l.assertions.staleAdopted ||
    l.assertions.lostUpdates ||
    l.assertions.scopedMismatch ||
    l.assertions.duplicateExternalWrites ||
    l.assertions.longTextHits !== l.assertions.longTextQueries ||
    l.statuses.ok + l.statuses.conflict409 !== l.requests ||
    l.taskAccepted + l.factsAccepted + l.statuses.conflict409 !== l.writes ||
    l.writes + l.reads !== l.requests
  );
}
async function main() {
  const started = performance.now();
  const db = await createStore(
    databaseUrl ? { databaseUrl } : embeddedDataDir ? { dataDir: embeddedDataDir } : {},
  );
  // Give the projection consumer its own pool on real PostgreSQL so request
  // workers cannot starve visibility draining behind the shared pool queue.
  const consumerDb = databaseUrl ? await createStore({ databaseUrl }) : db;
  const report: Record<string, unknown> = {
    environment: {
      node: process.version,
      platform: process.platform,
      cpus: (await import("node:os")).cpus().length,
      totalMemoryMiB: Math.round((await import("node:os")).totalmem() / 1024 / 1024),
      storage: databaseUrl
        ? "postgresql:isolated-pgvector"
        : embeddedDataDir
          ? `pglite:${embeddedDataDir}`
          : "pglite:memory",
    },
    plan: PLAN,
    revision: process.env.MYMUSE_BENCH_REVISION,
    runId,
    ann: "mock",
    config: {
      ...(coordinated
        ? { coordination: background ? "scope-transaction-before-refresh" : "scope-before-refresh" }
        : {}),
      scenarios,
      concurrencyLevels,
      warmupMs,
      totalSeconds,
      sampleMs: totalSeconds > 0 ? undefined : sampleMs,
      sampleIntervalMs,
      consumerWorkers: databaseUrl ? num("consumer-workers", 4) : 1,
      rateLimit,
      annDelayMs,
    },
    results: {} as Record<string, unknown>,
  };
  try {
    const validScenarios = scenarios.filter((scenario) => SCENARIOS[scenario]);
    if (
      !validScenarios.length ||
      validScenarios.length !== scenarios.length ||
      !concurrencyLevels.length ||
      new Set(concurrencyLevels).size !== concurrencyLevels.length ||
      new Set(scenarios).size !== scenarios.length ||
      !concurrencyLevels.every((n) => Number.isInteger(n) && n >= 1 && n <= 128) ||
      sampleMs <= 0 ||
      rateLimit < 0 ||
      sampleIntervalMs < 100 ||
      warmupMs < 0 ||
      !Number.isInteger(num("consumer-workers", 4)) ||
      num("consumer-workers", 4) < 1 ||
      num("consumer-workers", 4) > 16 ||
      !planPresets[PLAN]
    )
      throw Error("Bad workload");
    if (!stream) await mkdir(dirname(output), { recursive: true });
    const perLevelMs =
      totalSeconds > 0
        ? Math.max(
            500,
            Math.floor(
              (totalSeconds * 1000) / Math.max(1, validScenarios.length * concurrencyLevels.length),
            ),
          )
        : sampleMs;
    (report.config as Record<string, unknown>).perLevelMs = perLevelMs;
    for (const scenario of validScenarios) {
      const config = SCENARIOS[scenario];
      const allScopes: { owner: string; agentId: string }[] = [];
      const levels = [];
      const warmups = [];
      for (const concurrency of concurrencyLevels) {
        // Otherwise the next level starts with a longer event history, so
        // concurrency and retained history size change at the same time.
        const scopes = await seedScenario(db, scenario, config, concurrency);
        allScopes.push(...scopes);
        if (warmupMs > 0) {
          const warm = await runLevel(
            db,
            consumerDb,
            scenario,
            config,
            scopes,
            concurrency,
            warmupMs,
          );
          warmups.push(warm);
          if (failed(warm)) throw Error("Warmup failure: " + JSON.stringify(warm));
        }
        const level = await runLevel(
          db,
          consumerDb,
          scenario,
          config,
          scopes,
          concurrency,
          perLevelMs,
        );
        levels.push(level);
        progress(
          JSON.stringify({
            scenario,
            c: concurrency,
            n: level.requests,
            p95: level.readLatency.p95Ms,
            errors: level.statuses.serverError,
            ...(failed(level)
              ? {
                  statuses: level.statuses,
                  consumerErrors: level.consumerErrors,
                  failureSummary: level.failureSummary,
                  writePhases: level.writePhases,
                  backlog: level.backlog,
                  assertions: level.assertions,
                  scheduled: level.scheduled,
                  arrivalsOverloaded: level.arrivalOverflow,
                  reads: level.reads,
                  writes: level.writes,
                  accepted: level.factsAccepted,
                  maxSampleGapMs: level.maxGapMs,
                  database: level.database,
                }
              : {}),
          }),
        );
        (report.results as Record<string, unknown>)[scenario] = {
          scopes: scopes.length,
          warmups,
          levels,
        };
        if (!stream) await writeFile(output + ".partial", JSON.stringify(report), "utf8");
        if (failed(level))
          throw Error("Measurement failed in " + scenario + " at concurrency " + concurrency);
      }
      const reconcile = [];
      for (const scope of allScopes) {
        reconcile.push(await reconcileProjection(db, scope.owner, scope.agentId));
      }
      (report.results as Record<string, unknown>)[scenario] = {
        scopes: config.tenants ?? 1,
        levels,
        warmups,
        reconcileOk: reconcile.every((item) => item.ok),
        reconcile: reconcile.map((item) => ({
          ok: item.ok,
          expected: item.expected,
          actual: item.actual,
        })),
      };
      progress(
        JSON.stringify({
          scenario,
          levels: levels.map((l) => ({
            c: l.concurrency,
            rps: l.throughputPerSecond,
            p95: l.readLatency.p95Ms,
            conflicts: l.statuses.conflict409,
            lostUpdates: l.assertions.lostUpdates,
            leaks: l.assertions.leaks,
          })),
        }),
      );
    }
  } finally {
    if (consumerDb !== db) await consumerDb.close();
    await db.close();
  }
  report.elapsedMs = Math.round(performance.now() - started);
  if (stream) {
    process.stdout.write(JSON.stringify(report) + "\n");
  } else {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2), { encoding: "utf8", flag: "wx" });
    console.log(JSON.stringify({ output, elapsedMs: report.elapsedMs }));
  }
  for (const result of Object.values(
    report.results as Record<
      string,
      { reconcileOk: boolean; levels: Awaited<ReturnType<typeof runLevel>>[] }
    >,
  )) {
    if (!result.reconcileOk || result.levels.some(failed)) process.exitCode = 1;
  }
}

await main();
