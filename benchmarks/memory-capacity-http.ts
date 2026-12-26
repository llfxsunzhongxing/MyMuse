// Synthetic, embedded PGlite and loopback BGE only. Never use the daily database.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createReadStream, writeSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";

const semantic = process.argv.includes("--semantic");
const holdout = process.argv.includes("--holdout");
const novel = process.argv.includes("--novel");
const blind = process.argv.includes("--blind48");
const unseen = process.argv.includes("--unseen24");
const external = process.argv.includes("--external32");
const contrast = process.argv.includes("--contrast32");
assert(
  Number(contrast) +
    Number(external) +
    Number(unseen) +
    Number(blind) +
    Number(novel) +
    Number(holdout) <=
    1,
);
const probes = JSON.parse(
  await readFile(
    contrast
      ? "benchmarks/memory-scale-b/contrast-32.json"
      : external
        ? "benchmarks/memory-scale-b/external-32.json"
        : unseen
          ? "benchmarks/memory-scale-b/unseen-24.json"
          : blind
            ? "benchmarks/memory-scale-b/blind-48.json"
            : novel
              ? "benchmarks/memory-scale-b/transfer-24.json"
              : holdout
                ? "benchmarks/memory-scale-b/paraphrase-24.json"
                : "benchmarks/memory-retrieval.json",
    "utf8",
  ),
) as string[][];
assert.equal(probes.length, external || contrast ? 32 : blind ? 48 : 24);
const live = process.argv.includes("--live-expansion");
if (live)
  assert(
    semantic &&
      !process.argv.includes("--hints") &&
      process.env.MYMUSE_MEMORY_API_KEY &&
      process.env.MYMUSE_MEMORY_MODEL,
  );
// Count transport attempts independently from hints actually accepted.
// No URL path, request content, identifier or auth header goes into the log.
let providerAttempts = 0;
if (live)
  channel("undici:request:create").subscribe((data) => {
    const { request } = data as { request?: { origin?: string } };
    if (request?.origin === "https://api.deepseek.com") providerAttempts++;
  });
const hintsAt = process.argv.indexOf("--hints");
const hints: Record<string, string[]> =
  hintsAt > 0 ? JSON.parse(await readFile(process.argv[hintsAt + 1], "utf8")) : {};
if (hintsAt > 0) assert(semantic && probes.every(([q]) => hints[q]?.length));
const corpus = process.argv[2];
const hash = createHash("sha256");
for await (const chunk of createReadStream(corpus)) hash.update(chunk);
const digest = hash.digest("hex");
assert.equal(digest, "7df955f8d5feed96b77ecaf089c224fcbf93c917424323b23cc3999f5f14dca6");
let agentCoreUrl = process.env.MYMUSE_BENCH_URL;
delete process.env.MYMUSE_RETRIEVAL_BACKEND;
assert(agentCoreUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(agentCoreUrl));
const recovery = process.argv.includes("--recovery");
let relay: ReturnType<typeof createServer> | undefined;
let batches = 0;
if (recovery) {
  assert(semantic && hintsAt > 0 && !process.argv.includes("--extended-timeout"));
  const target = new URL(agentCoreUrl);
  assert.equal(target.hostname, "127.0.0.1");
  relay = createServer(async (req, res) => {
    if (req.url === "/v1/memory/pages" && [31, 32].includes(++batches)) await delay(12100);
    const forward = request(
      {
        hostname: "127.0.0.1",
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 500, up.headers);
        up.pipe(res);
      },
    );
    forward.on("error", () => res.destroy());
    req.pipe(forward);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  assert(address && typeof address !== "string");
  agentCoreUrl = "http://127.0.0.1:" + address.port;
}
const root = process.cwd();
const dataDir = await mkdtemp(join(tmpdir(), "muse-vector-"));
process.chdir(dataDir);
process.env.MYMUSE_VECTOR_RECALL = "true";
process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
const extended = process.argv.includes("--extended-timeout");
if (extended) process.env.MYMUSE_VECTOR_TIMEOUT_MS = "600000";
else delete process.env.MYMUSE_VECTOR_TIMEOUT_MS;
const { createStore } = await import("../apps/server/src/db.ts");
const { createApp } = await import("../apps/server/src/app.ts");
const { remember } = await import("../apps/server/src/personal.ts");
const db = await createStore({});
const { app, agent, auth } = await createApp(db, {
  mode: "sample",
  rateLimitMax: process.argv.includes("--soak") ? 6000 : undefined,
  host: "127.0.0.1",
  port: 0,
  publicUrl: "http://127.0.0.1",
  allowedOrigins: [],
  googleRedirectUri: "http://127.0.0.1/api/google/callback",
  agentBackend: "sample",
  dataDir,
  computerEnabled: false,
  encryptionKey: randomBytes(32).toString("base64"),
  agentCoreUrl,
});
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
const owner = "local-user";
const { token } = await auth.session();
let pages = 0,
  encoded = 0,
  bytes = 0;
let timings: Record<string, number[]> = {};
function record(stage: string, ms: number) {
  timings[stage] ??= [];
  timings[stage].push(ms);
}
channel("mymuse.memory.stage").subscribe((m) => {
  const { stage, ms } = m as { stage: string; ms: number };
  record(stage, ms);
});
function stageSummary() {
  return Object.fromEntries(
    Object.entries(timings).map(([key, values]) => {
      values.sort((a, b) => a - b);
      return [
        key,
        {
          n: values.length,
          sum: Math.round(values.reduce((a, b) => a + b, 0)),
          p95: Math.round(values[Math.ceil(values.length * 0.95) - 1]),
          max: Math.round(values.at(-1)!),
        },
      ];
    }),
  );
}
let permutation: number[] | undefined;
channel("mymuse.vector.permutation").subscribe((data) => {
  permutation = data as number[];
});
channel("mymuse.vector.pages").subscribe((m: unknown) => {
  const r = m as { pages: number; encoded: number; bytes: number };
  record(r.pages ? "publishHttp" : "lookupHttp", (m as { elapsedMs: number }).elapsedMs);
  pages += r.pages;
  if (process.argv.includes("--cut-publication") && pages >= 128) {
    // stdout may be a pipe. Persist the counter before the intentional exit.
    // A second in-flight batch can already be durable without a response.
    writeSync(1, JSON.stringify({ cut: { threshold: 128, acknowledged: pages } }) + "\n");
    process.exit(71);
  }
  encoded += r.encoded;
  bytes += r.bytes;
});
channel("mymuse.vector.recovery").subscribe((recovery) =>
  console.log(JSON.stringify({ recovery })),
);
channel("mymuse.vector.degraded").subscribe((event) =>
  console.log(JSON.stringify({ degraded: event })),
);
const count = 100000;
const cases: string[][] = [];
const bait = new Set<string>();
const started = performance.now();
try {
  if (!server.listening) await once(server, "listening");
  let batch: unknown[] = [];
  let i = 0;
  const revisions = new Map<string, number>();
  async function flush() {
    if (!batch.length) return;
    await db.query(
      `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT x->>'owner',x->>'agentId',(f->>'revision')::int,f->>'key',tstzrange((f->>'from')::timestamptz,(f->>'until')::timestamptz,'[)'),(f->>'known')::timestamptz,f
 FROM jsonb_array_elements($1::jsonb) x CROSS JOIN LATERAL (SELECT x->'fact' f) t`,
      [JSON.stringify(batch)],
    );
    batch = [];
  }
  for await (const line of createInterface({
    input: createReadStream(corpus),
    crlfDelay: Infinity,
  })) {
    const r = JSON.parse(line);
    const home = r.owner === "scale-user" && r.agentId === "default";
    const revision = ++i;
    if (home) {
      if (semantic && revision > count - 2 * probes.length) {
        const slot = revision - (count - 2 * probes.length) - 1;
        const [query, positive, negative] = probes[slot % probes.length];
        const factKey = `档案${revision}`;
        if (slot < probes.length) cases.push([query, factKey]);
        Object.assign(r, {
          factKey,
          value: slot < probes.length ? positive : negative,
          layer: "fact",
          depends: [],
          suspends: [],
          nextStep: undefined,
        });
      }
      assert.equal(revision <= count, true);
      revisions.set(r.factKey, revision);
      if (!semantic && i % 997 === 1 && cases.length < 96) cases.push([r.value, r.factKey]);
    } else bait.add(r.factKey);
    const depends = r.depends.map(({ key }: { key: string }) => {
      const rev = revisions.get(key);
      assert(rev);
      return { key, revision: rev };
    });
    batch.push({
      owner: home ? owner : r.owner,
      agentId: r.agentId,
      fact: {
        key: r.factKey,
        revision,
        depends,
        source: r.source,
        from: r.validFrom,
        until: r.validUntil ?? undefined,
        known: new Date(Date.parse("2026-01-01T00:00:00Z") + revision).toISOString(),
        status: r.status,
        layer: r.layer,
        value: r.value,
        nextStep: r.nextStep,
        suspends: r.suspends,
      },
    });
    if (batch.length >= 512) await flush();
  }
  await flush();
  assert.equal(revisions.size, count);
  assert.equal(bait.size, 100);
  await db.query("analyze personal_events");
  console.log(
    JSON.stringify({
      digest,
      count,
      baits: bait.size,
      loadMs: Math.round(performance.now() - started),
      backend: "PGlite BGE page cache",
      extended,
      deltaOnly: process.argv.includes("--delta-only"),
      holdout,
      novel,
      expanded: hintsAt > 0 || live,
      live,
      contrast,
      external,
      unseen,
      blind,
      probe: semantic
        ? `${probes.length} paraphrases + ${probes.length} distractors top8`
        : "verbatim value top8",
    }),
  );
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/api/personal/suggest";
  async function run(name: string, n: number, concurrency: number, offset = 0) {
    timings = {};
    const previousAttempts = providerAttempts;
    pages = encoded = bytes = 0;
    const durations: number[] = [];
    const ranks: number[] = [];
    const priorRanks: number[] = [];
    const priorDistractors: number[] = [];
    const distractors: number[] = [];
    const clarify: number[] = [];
    const missingExpansion: number[] = [];
    let used = 0;
    let hit = 0,
      vector = 0;
    const start = performance.now();
    for (let i = 0; i < n; i += concurrency) {
      await Promise.all(
        Array.from({ length: Math.min(concurrency, n - i) }, async (_, j) => {
          const index = (offset + i + j) % cases.length;

          permutation = undefined;
          const text = name === "update" ? "新增的个人预约事项" : cases[index][0];
          const before = performance.now();
          const result = await new Promise<{
            uncertain?: string[];
            expansion: string;
            vectorRecall: boolean;
            related: string[];
          }>((resolve, reject) => {
            const req = request(
              url,
              {
                method: "POST",
                agent: false, // Do not reuse idle sockets across database rebuilds.
                headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
                signal: AbortSignal.timeout(650000),
              },
              (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (part) => {
                  data += part;
                });
                res.on("error", reject);
                res.on("end", () => {
                  try {
                    assert.equal(res.statusCode, 200);
                    resolve(JSON.parse(data));
                  } catch (e) {
                    reject(e);
                  }
                });
              },
            );
            req.on("error", reject);
            req.end(JSON.stringify({ text, retrievalHints: hints[text], expandQuery: live }));
          });
          durations.push(Math.round(performance.now() - before));
          if (result.vectorRecall) vector++;
          if (result.expansion === "used") used++;
          else if (live) missingExpansion.push(index);

          if (name === "semantic") {
            if (
              result.uncertain?.includes(cases[index][1]) &&
              result.uncertain.includes("档案" + (count - probes.length + index + 1))
            )
              clarify.push(index);
            const order = permutation as number[] | undefined;
            ranks[index] = result.related.indexOf(cases[index][1]) + 1;
            distractors[index] =
              result.related.indexOf("档案" + (count - probes.length + index + 1)) + 1;
            if (order) {
              assert.deepEqual(
                [...order].sort(),
                result.related.map((_, i) => i),
              );
              priorRanks[index] = ranks[index] ? order[ranks[index] - 1] + 1 : 0;
              priorDistractors[index] = distractors[index] ? order[distractors[index] - 1] + 1 : 0;
            }
          }
          for (const k of result.related) assert(!bait.has(k));
          if (result.related.includes(name === "update" ? cases[1][1] : cases[index][1])) hit++;
          else if (name !== "retract") console.log(JSON.stringify({ miss: index }));
          if (name === "retract") assert(!result.related.includes(cases[0][1]));
        }),
      );
    }
    durations.sort((a, b) => a - b);
    const quant = (p: number) => durations[Math.ceil(n * p) - 1];
    console.log(
      JSON.stringify({
        name,
        n,
        concurrency,
        hit,
        ...(ranks.length
          ? {
              clarify,
              priorRanks,
              priorDistractors,
              ranks,
              distractors,
              top1: ranks.filter((r) => r === 1).length,
              mrr: ranks.reduce((s, r) => s + (r ? 1 / r : 0), 0) / n,
              wrongFirst: distractors.filter((r, i) => r && (!ranks[i] || r < ranks[i])).length,
            }
          : {}),
        used,
        ...(live
          ? { missingExpansion, providerAttempts: providerAttempts - previousAttempts }
          : {}),
        vector,
        p50: quant(0.5),
        p95: quant(0.95),
        max: quant(1),
        elapsed: Math.round(performance.now() - start),
        pages,
        encoded,
        bytes,
        stages: stageSummary(),
        nodePeakMB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    );
    if ((live || hintsAt > 0) && used !== n) process.exitCode = 1;
    if (recovery && name === "initial") {
      assert.equal(vector, 0);
      assert(pages > 0 && pages < 512);
      const before = pages;
      const start = performance.now();
      while (pages < 512 && performance.now() - start < 22000) await delay(50);
      console.log(
        JSON.stringify({
          before,
          after: pages,
          batches,
          backgroundMs: Math.round(performance.now() - start),
        }),
      );
      assert.equal(pages, 512);
      assert.equal(batches, 64);
    } else if (
      vector !== n ||
      (name !== "retract" && !(semantic && name === "initial") && hit !== n)
    )
      process.exitCode = 1;
    if (!["initial", "update", "retract"].includes(name)) {
      assert.equal(pages, 0);
      assert.equal(encoded, 0);
    }

    if (name === "update") assert.equal(hit, n);
  }
  await run("initial", 1, 1);
  if (extended) delete process.env.MYMUSE_VECTOR_TIMEOUT_MS;
  if (semantic) {
    await run("semantic", probes.length, 1);
    if (process.argv.includes("--soak")) {
      assert(!live && hintsAt > 0);
      const seconds = Number(process.argv[process.argv.indexOf("--soak") + 1]);
      assert(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 86400);
      const start = performance.now();
      do {
        await run("soak", probes.length * 2, 8);
        console.log(
          JSON.stringify({
            seconds: Math.round((performance.now() - start) / 1000),
            rssMB: Math.round(process.memoryUsage().rss / 1048576),
          }),
        );
      } while (performance.now() - start < seconds * 1000);
    }
  } else {
    if (process.argv.includes("--delta-only")) {
      await run("refresh", 1, 1, 1);
    } else {
      await run("warm", 24, 1, 1);
      await run("concurrent", 40, 4, 25);
      await run("burst", 24, 8, 65);
    }
    await remember(db, owner, { key: cases[1][1], expected: count, value: "新增的个人预约事项" });
    await run("update", 1, 1);
    assert(pages <= 2);
    assert(encoded <= 1);
    await remember(db, owner, {
      key: cases[0][1],
      expected: count + 1,
      value: "移除",
      status: "retracted",
    });
    await run("retract", 1, 1);
    assert.equal(encoded, 0);
  }
} finally {
  relay?.close();
  server.close();
  await agent.stop();
  await db.close();
  process.chdir(root);
  await rm(dataDir, { recursive: true, force: true });
}
