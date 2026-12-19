// Isolated pgvector HNSW / IVFFlat parameter experiment for plan B.
// Synthetic vectors only; connects to the loopback-only instance on port 55489
// and never touches the daily database. Writes a local JSON report.
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import pg from "pg";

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
const numberArg = (name: string, fallback: number) => {
  const raw = args[name];
  const value = typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(value) ? value : fallback;
};
const stringArg = (name: string, fallback: string) => {
  const raw = args[name];
  return typeof raw === "string" ? raw : fallback;
};

const port = numberArg("port", 55489);
const passwordFile = stringArg(
  "password-file",
  "D:/MyMuse-work/memory-scale-b/tmp/pg-password.txt",
);
const output = resolve(
  stringArg("output", "D:/MyMuse-work/memory-scale-b/reports/pgvector-bench.json"),
);
const n = numberArg("vectors", 5000);
const dim = numberArg("dim", 512);
const clusters = numberArg("clusters", 32);
const queryCount = numberArg("queries", 120);
const k = numberArg("k", 10);
const efSearchGrid = stringArg("ef-search-grid", "40,80,160,320")
  .split(",")
  .map(Number)
  .filter(Number.isFinite);
const buildConfigs = stringArg("build-configs", "16:128")
  .split(",")
  .map((item) => {
    const [m, ef] = item.split(":").map(Number);
    return { m, efConstruction: ef };
  })
  .filter((item) => Number.isFinite(item.m) && Number.isFinite(item.efConstruction));
const ivfLists = numberArg("ivf-lists", 0);
const ivfListsGrid = stringArg("ivf-lists-grid", ivfLists > 0 ? String(ivfLists) : "")
  .split(",")
  .map(Number)
  .filter((value) => Number.isFinite(value) && value > 0);
const ivfProbesGrid = stringArg("ivf-probes-grid", "1,4,8,16")
  .split(",")
  .map(Number)
  .filter(Number.isFinite);
const seed = numberArg("seed", 20261219);
const datasetDir = stringArg("dataset-dir", "");
const vectorsFile = stringArg("vectors-file", "");
const visibilityGrid = stringArg("visibility-grid", "1,0.1,0.01,0.001")
  .split(",")
  .map(Number)
  .filter(Number.isFinite);

function readNpyFloat32(path: string): { data: Float32Array; shape: number[] } {
  const buffer = readFileSync(path);
  if (buffer[0] !== 0x93 || buffer.toString("ascii", 1, 6) !== "NUMPY") {
    throw new Error(`not an npy file: ${path}`);
  }
  const major = buffer[6];
  const headerLength = major === 1 ? buffer.readUInt16LE(8) : buffer.readUInt32LE(8);
  const headerStart = major === 1 ? 10 : 12;
  const header = buffer.toString("latin1", headerStart, headerStart + headerLength);
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1] ?? "";
  if (!descr.includes("f4")) throw new Error(`unsupported npy dtype ${descr}`);
  const shapeMatch = /'shape':\s*\(([^)]*)\)/.exec(header);
  const shape = (shapeMatch?.[1] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(Number);
  const count = shape.reduce((a, b) => a * b, 1);
  const start = headerStart + headerLength;
  const copy = Buffer.from(buffer.subarray(start, start + count * 4));
  const view = new Float32Array(copy.buffer, copy.byteOffset, count);
  return { data: Float32Array.from(view), shape };
}

function readJsonlFile<T>(path: string): T[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

type DatasetChunk = { id: number; owner: string; agentId: string; bucket: number; active: boolean };
type DatasetQueryMeta = {
  id: string;
  category: string;
  query: string;
  owner: string;
  agentId: string;
  expectedChunkIds: number[];
};
type DatasetQuery = DatasetQueryMeta & { vector: Float32Array; literal: string };

async function runDataset(client: pg.Client, started: number, outputPath: string) {
  const directory = resolve(datasetDir);
  const chunks = readJsonlFile<DatasetChunk>(resolve(directory, "chunks-meta.jsonl"));
  const metaQueries = readJsonlFile<DatasetQueryMeta>(resolve(directory, "queries-meta.jsonl"));
  const vectorsPath = resolve(vectorsFile || resolve(directory, "vectors.npy"));
  const vectors = readNpyFloat32(vectorsPath);
  const queryVectors = readNpyFloat32(resolve(directory, "query-vectors.npy"));
  const n = chunks.length;
  const vectorDim = vectors.shape[1] ?? dim;
  const queryCountReal = metaQueries.length;
  if (vectors.data.length !== n * vectorDim) {
    throw new Error(`vector count mismatch: ${vectors.data.length} vs ${n}x${vectorDim}`);
  }
  if (queryVectors.data.length !== queryCountReal * vectorDim) {
    throw new Error(`query vector mismatch: ${queryVectors.data.length} vs ${queryCountReal}x${vectorDim}`);
  }
  const queries: DatasetQuery[] = metaQueries.map((meta, index) => {
    const vector = queryVectors.data.slice(index * vectorDim, (index + 1) * vectorDim);
    return {
      ...meta,
      vector,
      literal: `[${Array.from(vector).join(",")}]`,
    };
  });
  const owners = chunks.map((chunk) => chunk.owner);
  const agents = chunks.map((chunk) => chunk.agentId);
  const buckets = chunks.map((chunk) => chunk.bucket);
  const active = chunks.map((chunk) => chunk.active);
  const ids = chunks.map((chunk) => chunk.id);
  const expectedSets = queries.map((query) => new Set(query.expectedChunkIds));

  await client.query("DROP TABLE IF EXISTS scale_b_vectors");
  await client.query(
    `CREATE TABLE scale_b_vectors(
      id bigint PRIMARY KEY,
      owner text NOT NULL,
      agent_id text NOT NULL,
      bucket int NOT NULL,
      active boolean NOT NULL,
      embedding vector(${vectorDim}) NOT NULL
    )`,
  );
  const insertStarted = performance.now();
  const batchSize = 200;
  for (let start = 0; start < n; start += batchSize) {
    const end = Math.min(n, start + batchSize);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (let i = start; i < end; i++) {
      const offset = i * vectorDim;
      const literal = `[${Array.from(vectors.data.subarray(offset, offset + vectorDim)).join(",")}]`;
      params.push(ids[i], owners[i], agents[i], buckets[i], active[i], literal);
      const base = params.length;
      placeholders.push(
        `($${base - 5},$${base - 4},$${base - 3},$${base - 2},$${base - 1},$${base}::vector)`,
      );
    }
    await client.query(
      `INSERT INTO scale_b_vectors(id,owner,agent_id,bucket,active,embedding) VALUES ${placeholders.join(",")}`,
      params,
    );
  }
  const insertMs = performance.now() - insertStarted;
  await client.query("ANALYZE scale_b_vectors");

  function exactTop(query: DatasetQuery, bucketLimit: number) {
    const scored: { id: number; score: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue;
      if (owners[i] !== query.owner || agents[i] !== query.agentId) continue;
      if (buckets[i] >= bucketLimit) continue;
      const offset = i * vectorDim;
      let dot = 0;
      for (let d = 0; d < vectorDim; d++) dot += vectors.data[offset + d] * query.vector[d];
      scored.push({ id: ids[i], score: dot });
    }
    scored.sort((a, b) => b.score - a.score || a.id - b.id);
    return scored.slice(0, k).map((item) => item.id);
  }
  const exactCache = new Map<string, number[]>();
  function cachedExact(index: number, query: DatasetQuery, bucketLimit: number) {
    const key = `${index}|${bucketLimit}`;
    let value = exactCache.get(key);
    if (!value) {
      value = exactTop(query, bucketLimit);
      exactCache.set(key, value);
    }
    return value;
  }
  function recall(exact: number[], got: number[]) {
    if (!exact.length) return 1;
    const set = new Set(got);
    return exact.filter((id) => set.has(id)).length / Math.min(k, exact.length);
  }
  function stats(values: number[]) {
    const sorted = [...values].sort((a, b) => a - b);
    const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
    return {
      meanMs: Math.round((values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)) * 1000) / 1000,
      p50Ms: Math.round(pick(0.5) * 1000) / 1000,
      p95Ms: Math.round(pick(0.95) * 1000) / 1000,
      maxMs: Math.round(Math.max(...values) * 1000) / 1000,
    };
  }
  async function evaluate(bucketLimit: number, setClause: string, setting: string) {
    const recalls: number[] = [];
    const expectedHits: number[] = [];
    const latencies: number[] = [];
    await client.query(setClause);
    for (let index = 0; index < queries.length; index++) {
      const query = queries[index];
      const exact = cachedExact(index, query, bucketLimit);
      const startedQuery = performance.now();
      const result = await client.query(
        `SELECT id FROM scale_b_vectors WHERE active AND owner=$1 AND agent_id=$2 AND bucket < $3 ORDER BY embedding <#> $4::vector LIMIT ${k}`,
        [query.owner, query.agentId, bucketLimit, query.literal],
      );
      latencies.push(performance.now() - startedQuery);
      const got = result.rows.map((row) => Number(row.id));
      recalls.push(recall(exact, got));
      expectedHits.push(got.some((id) => expectedSets[index].has(id)) ? 1 : 0);
    }
    const mean = (values: number[]) =>
      Math.round((values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)) * 1e6) / 1e6;
    return {
      setting,
      recallAt10: mean(recalls),
      recallMin: Math.round(Math.min(...recalls) * 1e6) / 1e6,
      expectedChunkHitAt10: mean(expectedHits),
      latency: stats(latencies),
    };
  }

  const hnsw: Record<string, unknown>[] = [];
  for (const config of buildConfigs) {
    await client.query("DROP INDEX IF EXISTS scale_b_hnsw");
    const buildStarted = performance.now();
    await client.query(
      `CREATE INDEX scale_b_hnsw ON scale_b_vectors USING hnsw (embedding vector_ip_ops) WITH (m = ${config.m}, ef_construction = ${config.efConstruction})`,
    );
    const buildMs = performance.now() - buildStarted;
    const size = await client.query("SELECT pg_relation_size('scale_b_hnsw') AS bytes");
    const sweep: Record<string, unknown> = {};
    for (const efSearch of efSearchGrid) {
      sweep[String(efSearch)] = await evaluate(
        1000,
        `SET enable_seqscan = off; SET hnsw.ef_search = ${efSearch}`,
        `hnsw.ef_search=${efSearch}`,
      );
    }
    const filters: Record<string, unknown> = {};
    for (const visibility of visibilityGrid) {
      const bucketLimit = Math.max(1, Math.round(1000 * visibility));
      const relaxed = await evaluate(
        bucketLimit,
        `SET enable_seqscan = off; SET hnsw.ef_search = 80; SET hnsw.iterative_scan = relaxed_order`,
        `iterative_scan=relaxed_order,visibility=${visibility}`,
      );
      const off = await evaluate(
        bucketLimit,
        `SET enable_seqscan = off; SET hnsw.ef_search = 80; SET hnsw.iterative_scan = off`,
        `iterative_scan=off,visibility=${visibility}`,
      );
      filters[String(visibility)] = { bucketLimit, relaxed, off };
    }
    hnsw.push({
      m: config.m,
      efConstruction: config.efConstruction,
      buildMs: Math.round(buildMs),
      indexBytes: Number(size.rows[0].bytes),
      efSearchSweep: sweep,
      filters,
    });
  }

  const ivf: Record<string, unknown>[] = [];
  for (const lists of ivfListsGrid) {
    await client.query("DROP INDEX IF EXISTS scale_b_hnsw");
    await client.query("DROP INDEX IF EXISTS scale_b_ivf");
    const buildStarted = performance.now();
    await client.query(
      `CREATE INDEX scale_b_ivf ON scale_b_vectors USING ivfflat (embedding vector_ip_ops) WITH (lists = ${lists})`,
    );
    const buildMs = performance.now() - buildStarted;
    const size = await client.query("SELECT pg_relation_size('scale_b_ivf') AS bytes");
    const sweep: Record<string, unknown> = {};
    for (const probes of ivfProbesGrid) {
      if (probes > lists) continue;
      sweep[String(probes)] = await evaluate(
        1000,
        `SET enable_seqscan = off; SET ivfflat.probes = ${probes}`,
        `ivfflat.probes=${probes}`,
      );
    }
    ivf.push({
      lists,
      buildMs: Math.round(buildMs),
      indexBytes: Number(size.rows[0].bytes),
      probesSweep: sweep,
    });
  }

  const report = {
    synthetic: false,
    datasetDir: directory,
    vectorsFile: vectorsPath,
    isolation: { host: "127.0.0.1", port, database: "mymuse_scale_b" },
    pgvector: (await client.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rows[0],
    dataset: { vectors: n, dimension: vectorDim, queries: queries.length, k },
    insertMs: Math.round(insertMs),
    hnsw,
    ivfflat: ivf,
    elapsedMs: Math.round(performance.now() - started),
  };
  await client.query("DROP TABLE IF EXISTS scale_b_vectors");
  await client.end();
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(report, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        output: outputPath,
        dataset: report.dataset,
        insertMs: report.insertMs,
        hnsw: hnsw.map((item) => ({
          m: item.m,
          efConstruction: item.efConstruction,
          buildMs: item.buildMs,
          indexBytes: item.indexBytes,
          efSearch: Object.fromEntries(
            Object.entries(item.efSearchSweep as Record<string, { recallAt10: number; expectedChunkHitAt10: number; latency: { p95Ms: number } }>).map(
              ([key, value]) => [
                key,
                {
                  recallAt10: value.recallAt10,
                  expectedHit: value.expectedChunkHitAt10,
                  p95Ms: value.latency.p95Ms,
                },
              ],
            ),
          ),
        })),
        ivfflat: ivf.map((item) => ({
          lists: item.lists,
          buildMs: item.buildMs,
          indexBytes: item.indexBytes,
          probes: Object.fromEntries(
            Object.entries(item.probesSweep as Record<string, { recallAt10: number; expectedChunkHitAt10: number; latency: { p95Ms: number } }>).map(
              ([key, value]) => [
                key,
                {
                  recallAt10: value.recallAt10,
                  expectedHit: value.expectedChunkHitAt10,
                  p95Ms: value.latency.p95Ms,
                },
              ],
            ),
          ),
        })),
        elapsedMs: report.elapsedMs,
      },
      null,
      2,
    ),
  );
}

function rng(initial: number) {
  let state = initial >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
function normalize(vector: Float32Array) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.max(Math.sqrt(sum), 1e-8);
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}
function gaussian(random: () => number) {
  const u = Math.max(random(), 1e-9);
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

async function main() {
  const started = performance.now();
  const password = (await readFile(passwordFile, "utf8")).trim();
  const client = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "mymuse_scale_b",
    password,
    database: "mymuse_scale_b",
  });
  await client.connect();
  await client.query("CREATE EXTENSION IF NOT EXISTS vector");
  if (datasetDir) {
    await runDataset(client, started, output);
    return;
  }
  await client.query("DROP TABLE IF EXISTS scale_b_vectors");
  await client.query(
    `CREATE TABLE scale_b_vectors(
      id bigint PRIMARY KEY,
      owner text NOT NULL,
      agent_id text NOT NULL,
      scope_id int NOT NULL,
      active boolean NOT NULL,
      embedding vector(${dim}) NOT NULL
    )`,
  );

  const random = rng(seed);
  const centers: Float32Array[] = [];
  for (let c = 0; c < clusters; c++) {
    const center = new Float32Array(dim);
    for (let d = 0; d < dim; d++) center[d] = gaussian(random);
    centers.push(normalize(center));
  }
  const vectors: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    const center = centers[Math.floor(random() * clusters)];
    const vector = new Float32Array(dim);
    for (let d = 0; d < dim; d++) vector[d] = center[d] + gaussian(random) * 0.35;
    vectors.push(normalize(vector));
  }
  const queries: { query: Float32Array; scopeId: number; scopeLimit: number }[] = [];
  for (let i = 0; i < queryCount; i++) {
    const row = Math.floor(random() * n);
    const query = new Float32Array(dim);
    for (let d = 0; d < dim; d++) query[d] = vectors[row][d] + gaussian(random) * 0.15;
    queries.push({ query: normalize(query), scopeId: 0, scopeLimit: 1000 });
  }
  const vectorLiteral = (vector: Float32Array) => `[${Array.from(vector).join(",")}]`;

  const insertStarted = performance.now();
  const batchSize = 250;
  for (let start = 0; start < n; start += batchSize) {
    const end = Math.min(n, start + batchSize);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (let i = start; i < end; i++) {
      const scope = i % 1000;
      params.push(i, `user-${scope % 20}`, scope % 3 === 0 ? "work" : "default", scope, true, vectorLiteral(vectors[i]));
      const base = params.length;
      placeholders.push(
        `($${base - 5},$${base - 4},$${base - 3},$${base - 2},$${base - 1},$${base}::vector)`,
      );
    }
    await client.query(
      `INSERT INTO scale_b_vectors(id,owner,agent_id,scope_id,active,embedding) VALUES ${placeholders.join(",")}`,
      params,
    );
  }
  const insertMs = performance.now() - insertStarted;

  function exactTop(query: Float32Array, scopeLimit: number) {
    const scored: { id: number; score: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (i % 1000 >= scopeLimit) continue;
      const vector = vectors[i];
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += vector[d] * query[d];
      scored.push({ id: i, score: dot });
    }
    scored.sort((a, b) => b.score - a.score || a.id - b.id);
    return scored.slice(0, k).map((item) => item.id);
  }
  function recall(exact: number[], got: number[]) {
    if (!exact.length) return 1;
    const set = new Set(got);
    return exact.filter((id) => set.has(id)).length / Math.min(k, exact.length);
  }
  function stats(values: number[]) {
    const sorted = [...values].sort((a, b) => a - b);
    const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
    return {
      meanMs: Math.round((values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)) * 1000) / 1000,
      p50Ms: Math.round(pick(0.5) * 1000) / 1000,
      p95Ms: Math.round(pick(0.95) * 1000) / 1000,
      maxMs: Math.round(Math.max(...values) * 1000) / 1000,
    };
  }
  const exactCache = new Map<string, number[]>();
  function cachedExact(index: number, query: Float32Array, scopeLimit: number) {
    const key = `${index}|${scopeLimit}`;
    let value = exactCache.get(key);
    if (!value) {
      value = exactTop(query, scopeLimit);
      exactCache.set(key, value);
    }
    return value;
  }
  async function evaluate(filter: string, scopeLimit: number, setClause: string, setting: string) {
    const recalls: number[] = [];
    const latencies: number[] = [];
    await client.query(setClause);
    for (let index = 0; index < queries.length; index++) {
      const query = queries[index];
      const exact = cachedExact(index, query.query, scopeLimit);
      const startedQuery = performance.now();
      const result = await client.query(
        `SELECT id FROM scale_b_vectors WHERE ${filter} AND scope_id < $1 ORDER BY embedding <#> $2::vector LIMIT ${k}`,
        [scopeLimit, vectorLiteral(query.query)],
      );
      latencies.push(performance.now() - startedQuery);
      recalls.push(recall(exact, result.rows.map((row) => Number(row.id))));
    }
    return {
      setting,
      recallAt10: Math.round((recalls.reduce((a, b) => a + b, 0) / Math.max(1, recalls.length)) * 1e6) / 1e6,
      recallMin: Math.round(Math.min(...recalls) * 1e6) / 1e6,
      latency: stats(latencies),
    };
  }

  const hnsw: Record<string, unknown>[] = [];
  let hnswIndexBytes = 0;
  for (const config of buildConfigs) {
    await client.query("DROP INDEX IF EXISTS scale_b_hnsw");
    const buildStarted = performance.now();
    await client.query(
      `CREATE INDEX scale_b_hnsw ON scale_b_vectors USING hnsw (embedding vector_ip_ops) WITH (m = ${config.m}, ef_construction = ${config.efConstruction})`,
    );
    const buildMs = performance.now() - buildStarted;
    const size = await client.query(
      "SELECT pg_relation_size('scale_b_hnsw') AS bytes",
    );
    hnswIndexBytes = Number(size.rows[0].bytes);
    const sweep: Record<string, unknown> = {};
    for (const efSearch of efSearchGrid) {
      sweep[String(efSearch)] = await evaluate(
        "active AND owner IS NOT NULL",
        1000,
        `SET hnsw.ef_search = ${efSearch}`,
        `hnsw.ef_search=${efSearch}`,
      );
    }
    const filters: Record<string, unknown> = {};
    for (const visibility of [1, 0.1, 0.01, 0.001]) {
      const scopeLimit = Math.max(1, Math.round(1000 * visibility));
      const iterative = await evaluate(
        "active AND owner IS NOT NULL",
        scopeLimit,
        `SET hnsw.ef_search = 80; SET hnsw.iterative_scan = relaxed_order`,
        `iterative_scan=relaxed_order,visibility=${visibility}`,
      );
      const plain = await evaluate(
        "active AND owner IS NOT NULL",
        scopeLimit,
        `SET hnsw.ef_search = 80; SET hnsw.iterative_scan = off`,
        `iterative_scan=off,visibility=${visibility}`,
      );
      filters[String(visibility)] = { scopeLimit, relaxed: iterative, off: plain };
    }
    hnsw.push({
      m: config.m,
      efConstruction: config.efConstruction,
      buildMs: Math.round(buildMs),
      indexBytes: hnswIndexBytes,
      efSearchSweep: sweep,
      filters,
    });
  }

  let ivf: Record<string, unknown>[] = [];
  if (ivfLists > 0) {
    await client.query("DROP INDEX IF EXISTS scale_b_hnsw");
    await client.query("DROP INDEX IF EXISTS scale_b_ivf");
    const buildStarted = performance.now();
    await client.query(
      `CREATE INDEX scale_b_ivf ON scale_b_vectors USING ivfflat (embedding vector_ip_ops) WITH (lists = ${ivfLists})`,
    );
    const buildMs = performance.now() - buildStarted;
    const size = await client.query("SELECT pg_relation_size('scale_b_ivf') AS bytes");
    const sweep: Record<string, unknown> = {};
    for (const probes of ivfProbesGrid) {
      sweep[String(probes)] = await evaluate(
        "active AND owner IS NOT NULL",
        1000,
        `SET ivfflat.probes = ${probes}`,
        `ivfflat.probes=${probes}`,
      );
    }
    ivf = [
      {
        lists: ivfLists,
        buildMs: Math.round(buildMs),
        indexBytes: Number(size.rows[0].bytes),
        probesSweep: sweep,
      },
    ];
  }

  const report = {
    synthetic: true,
    isolation: { host: "127.0.0.1", port, database: "mymuse_scale_b" },
    pgvector: (await client.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rows[0],
    dataset: { vectors: n, dimension: dim, clusters, queries: queryCount, k },
    insertMs: Math.round(insertMs),
    hnsw,
    ivfflat: ivf,
    elapsedMs: Math.round(performance.now() - started),
  };
  await client.query("DROP TABLE IF EXISTS scale_b_vectors");
  await client.end();
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        output,
        dataset: report.dataset,
        insertMs: report.insertMs,
        hnsw: hnsw.map((item) => ({
          m: item.m,
          efConstruction: item.efConstruction,
          buildMs: item.buildMs,
          indexBytes: item.indexBytes,
          efSearch: Object.fromEntries(
            Object.entries(item.efSearchSweep as Record<string, { recallAt10: number; latency: { p95Ms: number } }>).map(
              ([key, value]) => [key, { recallAt10: value.recallAt10, p95Ms: value.latency.p95Ms }],
            ),
          ),
        })),
        ivfflat: ivf,
        elapsedMs: report.elapsedMs,
      },
      null,
      2,
    ),
  );
}

await main();
