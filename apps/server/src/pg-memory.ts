import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Store } from "./db.ts";
import { chunkText, type OutboxEvent, processOutbox } from "./memory-projection.ts";
import { localOutboxWaiter } from "./outbox-wake.ts";
import {
  backfillVectors,
  drainPage,
  fullLegacyScan,
  incrementalLegacyScan,
} from "./pg-bootstrap.ts";
import { boundedCoverage, boundedMode, installCoverage, publicationModel } from "./pg-bounded.ts";
import { withSchemaLock } from "./pg-schema.ts";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

export function pgEnabled() {
  return (
    ["pgvector", "ann", "hybrid", "exact"].includes(process.env.MYMUSE_RETRIEVAL_BACKEND ?? "") &&
    process.env.MYMUSE_RETRIEVAL_DISABLED !== "true"
  );
}
const encoded = z.object({
  model: z.string().regex(/^[a-f0-9]{64}$/),
  vectors: z.array(z.array(z.number().min(-1.001).max(1.001)).length(512)),
});
async function encode(
  url: string,
  texts: string[],
  query: boolean,
  timeoutMs = query ? 3500 : 15000,
) {
  const result = await internalJson(url, "/v1/memory/embed", {
    traceId: randomUUID(),
    spiffeId: runtimeSpiffeId(),
    timeoutMs,
    body: { texts, query },
  });
  if (result.status !== 200) throw Error("Embedding unavailable");
  const data = encoded.parse(result.body);
  if (
    data.vectors.length !== texts.length ||
    data.vectors.some((v) => Math.abs(Math.hypot(...v) - 1) > 0.01)
  )
    throw Error("Invalid embeddings");
  return { ...data, model: publicationModel(data.model) };
}
// The same test gates startup repair and reads. A surviving first chunk is
// insufficient evidence that the full revision was published.
function completeRevision(model: "$1" | "$3") {
  return `EXISTS (SELECT 1 FROM memory_chunks c
  WHERE c.owner=p.owner AND c.agent_id=p.agent_id AND c.fact_key=p.fact_key
    AND c.revision=p.revision AND c.model_fingerprint=${model} AND c.generation=1
  HAVING count(*)>0 AND count(c.embedding)=count(*) AND count(c.expected_chunks)=count(*)
    AND min(c.expected_chunks)=count(*) AND max(c.expected_chunks)=count(*)
    AND min(c.chunk_no)=0 AND max(c.chunk_no)=count(*)-1)`;
}
const activeModels = new WeakMap<Store, string>();
// Share only the in-flight model probe and schema initialization. Never
// cache a query, an embedding, or a failed startup. A Store is one pool.
const preparing = new WeakMap<Store, { url: string; promise: Promise<string> }>();
export function preparePg(db: Store, url: string): Promise<string> {
  const pending = preparing.get(db);
  if (pending)
    return pending.url === url
      ? pending.promise
      : Promise.reject(new Error("Different embedding service already starting"));
  const promise = initializePg(db, url).finally(() => {
    preparing.delete(db);
  });
  preparing.set(db, { url, promise });
  return promise;
}

async function initializePg(db: Store, url: string) {
  // Only the idempotent sentinel can wait for an independently starting
  // encoder. A failed trust check, response or SQL step is never retried.
  const until = performance.now() + 15000;
  let ready: Awaited<ReturnType<typeof encode>>;
  for (let i = 0; ; i++) {
    const remaining = Math.floor(until - performance.now());
    if (remaining <= 0) throw Error("Embedding startup deadline");
    try {
      ready = await encode(url, ["model"], false, remaining);
      break;
    } catch (err) {
      // A freshly spawned local encoder can take longer than 3.1s to bind.
      // Spread retries across application processes without extending the deadline.
      const wait = Math.min(100 * 2 ** i, 1000) + Math.floor(Math.random() * 80);
      if (
        i >= 18 ||
        (err as NodeJS.ErrnoException | null)?.code !== "ECONNREFUSED" ||
        performance.now() + wait >= until
      )
        throw err;
      await delay(wait);
    }
  }
  const { model } = ready;
  const bounded = boundedMode();
  // Concurrent CREATE OR REPLACE can race on the same pg_proc tuple.
  // Keep model I/O, legacy scans and backfill outside the migration transaction.
  await withSchemaLock(db, async (tx) => {
    if (bounded) {
      await installCoverage(tx);
      const ivf = process.env.MYMUSE_PG_INDEX === "ivfflat";
      await tx.query(
        ivf
          ? "CREATE INDEX IF NOT EXISTS memory_bounded_ivf ON memory_chunks USING ivfflat ((subvector(embedding,1,512)::halfvec(512)) halfvec_cosine_ops) WITH(lists=256) WHERE embedding IS NOT NULL"
          : "CREATE INDEX IF NOT EXISTS memory_bounded_hnsw ON memory_chunks USING hnsw ((embedding::halfvec(512)) halfvec_cosine_ops) WITH(m=16,ef_construction=128) WHERE embedding IS NOT NULL",
      );
    } else {
      await tx.query(
        "ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS embedding vector(512), ADD COLUMN IF NOT EXISTS expected_chunks integer",
      );
      await tx.query(
        "CREATE INDEX IF NOT EXISTS memory_dense_hnsw ON memory_chunks USING hnsw(embedding vector_cosine_ops) WHERE embedding IS NOT NULL",
      );
    }
    await tx.query(
      "CREATE INDEX IF NOT EXISTS memory_due_scope ON memory_outbox(next_attempt_at,owner,agent_id) WHERE processed_at IS NULL",
    );
  });
  if (bounded) {
    await incrementalLegacyScan(db, process.env.MYMUSE_PG_FULL_AUDIT === "true");
    await backfillVectors(db, model);
  } else {
    await fullLegacyScan(db);
    // Backfill projections predating this model without replaying future timers.
    await db.query(
      `INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
   SELECT p.owner,p.agent_id,p.revision,p.fact_key,'generation','pg:'||$1||':'||p.revision
   FROM memory_projection p WHERE p.usable AND NOT ${completeRevision("$1")}
   ON CONFLICT(owner,agent_id,dedupe_key) DO UPDATE SET processed_at=NULL,attempts=0,next_attempt_at=now(),last_error=NULL WHERE memory_outbox.processed_at IS NOT NULL`,
      [model],
    );
  }
  activeModels.set(db, model);
  return model;
}
export async function storeEmbeddings(
  tx: Store,
  event: OutboxEvent,
  texts: string[],
  revision: number,
  model: string,
  generation: number,
  url: string,
  terms?: string[],
) {
  const args = [event.owner, event.agent_id, event.fact_key, model, generation, revision];
  const key = "owner=$1 AND agent_id=$2 AND fact_key=$3 AND model_fingerprint=$4 AND generation=$5";
  await tx.query(
    `UPDATE memory_chunks dst SET embedding=src.embedding,index_id=src.index_id
    FROM memory_chunks src WHERE dst.owner=$1 AND dst.agent_id=$2 AND dst.fact_key=$3
    AND dst.model_fingerprint=$4 AND dst.generation=$5 AND dst.revision=$6 AND dst.embedding IS NULL
    AND src.owner=dst.owner AND src.agent_id=dst.agent_id AND src.fact_key=dst.fact_key
    AND src.model_fingerprint=dst.model_fingerprint AND src.generation=dst.generation
    AND src.content_hash=dst.content_hash AND src.embedding IS NOT NULL`,
    args,
  );
  // A pending superseded version must never remain searchable.
  await tx.query("DELETE FROM memory_chunks WHERE " + key + " AND revision<>$6", args);
  if (!texts.length) return;
  const { rows } = await tx.query<{ chunk_no: number }>(
    "SELECT chunk_no FROM memory_chunks WHERE " +
      key +
      " AND revision=$6 AND embedding IS NULL ORDER BY chunk_no",
    args,
  );
  for (let offset = 0; offset < rows.length; offset += 32) {
    const page = rows.slice(offset, offset + 32);
    const batch = await encode(
      url,
      page.map((r) => texts[r.chunk_no]),
      false,
    );
    if (batch.model !== model) throw Error("Embedding model changed");
    for (const [i, row] of page.entries()) {
      await tx.query(
        "UPDATE memory_chunks SET embedding=$7::vector,index_id=content_hash WHERE " +
          key +
          " AND revision=$6 AND chunk_no=$8",
        [...args, JSON.stringify(batch.vectors[i]), row.chunk_no],
      );
    }
  }
  const verified = await tx.query<{ chunk_no: number }>(
    "UPDATE memory_chunks SET expected_chunks=$7 WHERE " +
      key +
      " AND revision=$6 AND embedding IS NOT NULL RETURNING chunk_no",
    [...args, texts.length],
  );
  if (
    verified.rows.length !== texts.length ||
    verified.rows.some((r) => r.chunk_no < 0 || r.chunk_no >= texts.length)
  )
    throw Error("Incomplete vector publication");
  if (boundedMode()) {
    const { servingGeneration } = await import("./pg-generation.ts");
    if (generation !== (await servingGeneration(tx, event.owner, event.agent_id, model)))
      throw Error("Cannot certify an inactive generation");
    if (!terms?.length) throw Error("Missing search terms");
    const publication = await tx.query(
      `UPDATE memory_projection SET vector_model=$4,vector_revision=$5,search_terms=$6::text[]
       WHERE owner=$1 AND agent_id=$2 AND fact_key=$3 AND revision=$5 AND usable RETURNING revision`,
      [event.owner, event.agent_id, event.fact_key, model, revision, terms],
    );
    if (publication.rows.length !== 1) throw Error("Superseded vector publication");
  }
}
// The global estimate is a cost hint only. The real authorization predicates
// and current model/generation are applied independently on both plans.
export function vectorPlan(totalEstimate: number, scoped: number, configured?: string) {
  const width = configured === undefined ? NaN : Number(configured);
  const probes = [8, 16, 32, 48, 64, 96, 128].includes(width)
    ? width
    : totalEstimate > 0 && totalEstimate <= 320000
      ? 96
      : 48;
  const exact =
    Number.isSafeInteger(scoped) &&
    scoped >= 0 &&
    scoped <= 2048 &&
    Number.isFinite(totalEstimate) &&
    totalEstimate >= 8192 &&
    scoped * 4 <= totalEstimate;
  return { exact, probes };
}

export async function planForScope(db: Store, owner: string, agent: string, model: string) {
  // Limit the cost of counting even for a million-record owner. The PK can
  // satisfy this prefix with an index-only scan. Do not read other tenants'
  // keys, payloads or vector values to estimate selectivity.
  const {
    rows: [counts],
  } = await db.query<{ total: number; scoped: number }>(
    `
    SELECT reltuples::double precision AS total,
      CASE WHEN reltuples>=8192 THEN (SELECT count(*)::integer FROM (
        SELECT 1 FROM memory_chunks c
        WHERE c.owner=$1 AND c.agent_id=$2 AND c.model_fingerprint=$3
         AND c.generation=coalesce((SELECT generation FROM memory_live_generation
          WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3),1)
        LIMIT 2049
      ) sample) ELSE 2049 END AS scoped
    FROM pg_class WHERE oid='memory_chunks'::regclass`,
    [owner, agent, model],
  );
  return {
    ...vectorPlan(Number(counts?.total), Number(counts?.scoped), process.env.MYMUSE_PG_PROBES),
    allowWidening: Number(counts?.total) >= 8192 && Number(counts?.scoped) > 2048,
  };
}

// For sparse scopes score all eligible chunks before taking the first fact.
// Never limit unfiltered cross-tenant hits and then apply the access check.
export const sparseQuery = `SELECT c.revision,
     1-min(c.embedding::halfvec(512) <=> $1::halfvec(512)) AS score
   FROM memory_chunks c JOIN memory_projection p
    ON p.owner=c.owner AND p.agent_id=c.agent_id
      AND p.fact_key=c.fact_key AND p.revision=c.revision
   WHERE c.owner=$2 AND c.agent_id=$3 AND c.model_fingerprint=$4
     AND c.generation=coalesce((SELECT generation FROM memory_live_generation
       WHERE owner=$2 AND agent_id=$3 AND model_fingerprint=$4),1)
     AND c.embedding IS NOT NULL AND p.usable AND NOT p.stale AND p.status='active'
     AND p.vector_model=$4 AND p.vector_revision=p.revision
     AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
   GROUP BY c.revision ORDER BY 2 DESC,c.revision DESC LIMIT 128`;

// A caller can supply one request-local retry decision. Always open a new
// transaction after a timeout. Never re-embed or retry writes.
export type DisplayRetry = (stage: "vector" | "candidates", error: unknown) => boolean;

export async function pgSearch(
  db: Store,
  url: string,
  owner: string,
  agent: string,
  query: string,
  exact = process.env.MYMUSE_RETRIEVAL_BACKEND === "exact",
  retry?: DisplayRetry,
) {
  const batch = await encode(url, chunkText(query.slice(0, 800)), true);
  if (activeModels.get(db) !== batch.model) throw Error("Unexpected query model");
  const search = async (tx: Store) => {
    await tx.query("SET LOCAL statement_timeout='3500ms'");
    const plan = boundedMode() ? await planForScope(tx, owner, agent, batch.model) : undefined;
    const searchWidth = Number(process.env.MYMUSE_PG_EF_SEARCH ?? 1000);
    const ef = [40, 80, 160, 320, 640, 1000].includes(searchWidth) ? searchWidth : 1000;
    await tx.query(
      boundedMode() ? "SET LOCAL hnsw.ef_search=" + ef : "SET LOCAL hnsw.ef_search=160",
    );
    if (boundedMode() && process.env.MYMUSE_PG_INDEX === "ivfflat") {
      await tx.query("SET LOCAL ivfflat.probes=" + (plan?.probes ?? 48));
      await tx.query("SET LOCAL ivfflat.iterative_scan='relaxed_order'");
    }
    await tx.query("SET LOCAL hnsw.iterative_scan='strict_order'");
    if (exact && !boundedMode()) await tx.query("SET LOCAL enable_indexscan=off");
    const scores = new Map<number, number>();
    let exhausted = false;
    for (const vector of batch.vectors) {
      const sql = plan
        ? plan.exact
          ? sparseQuery
          : boundedQuery(exact)
        : `SELECT c.revision,1-(c.embedding <=> $1::vector) AS score
 FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
 WHERE c.owner=$2 AND c.agent_id=$3 AND c.model_fingerprint=$4 AND c.generation=1
 AND c.embedding IS NOT NULL AND p.usable AND p.status='active' AND NOT p.stale
 AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
 ORDER BY c.embedding <=> $1::vector LIMIT 128`;
      const params = [JSON.stringify(vector), owner, agent, batch.model];
      let { rows } = await tx.query<{ revision: number; score: number }>(sql, params);
      // Multiple chunks or ineligible old versions can crowd a short pool.
      // Try one larger pool only for an actually large scope. The second
      // query rechecks every candidate and replaces the first snapshot.
      if (!exact && plan?.allowWidening && rows.length < 10) {
        const wider = boundedQuery(false, true);
        if (wider !== sql)
          ({ rows } = await tx.query<{ revision: number; score: number }>(wider, params));
        if (rows.length < 10) exhausted = true;
      }
      for (const row of rows)
        scores.set(row.revision, Math.max(scores.get(row.revision) ?? -1, Number(row.score)));
    }
    const state = await coverage(tx, owner, agent, batch.model);
    return { scores, ...state, incomplete: state.incomplete || exhausted };
  };
  try {
    return await db.transaction(search);
  } catch (error) {
    if (retry?.("vector", error)) return db.transaction(search);
    throw error;
  }
}
export function boundedQuery(exact: boolean, widened = false) {
  const requested = Number(process.env.MYMUSE_PG_CANDIDATES ?? 128);
  const depth = widened ? 256 : [64, 96, 128, 256].includes(requested) ? requested : 128;
  // The exact comparator must aggregate *all* authorized, current chunks
  // before limiting facts. Only the ANN retrieval caps individual chunks.
  // A distinct but value-preserving expression lets us compare both access
  // methods on one relation, without dropping a live index or relying on cost ties.
  const column =
    process.env.MYMUSE_PG_INDEX === "ivfflat" ? "subvector(c.embedding,1,512)" : "c.embedding";
  const distance = "(" + column + "::halfvec(512) <=> $1::halfvec(512))";
  const order = exact ? "" : `ORDER BY ${distance} LIMIT ${depth}`;
  // Keep the exact pool narrow and materialized too. Otherwise a poor
  // selectivity estimate of vector_revision=revision can cause a full set
  // of random chunk lookups instead of one sequential pass plus hash join.
  return `WITH pool AS MATERIALIZED (
     SELECT c.fact_key,c.revision,${distance} AS distance
     FROM memory_chunks c
     WHERE c.owner=$2 AND c.agent_id=$3 AND c.model_fingerprint=$4 AND c.generation=coalesce((SELECT generation FROM memory_live_generation WHERE owner=$2 AND agent_id=$3 AND model_fingerprint=$4),1)
       AND c.embedding IS NOT NULL
     ${order}
   )
   SELECT pool.revision,1-min(pool.distance) as score
   FROM pool JOIN memory_projection p ON p.owner=$2 AND p.agent_id=$3
     AND p.fact_key=pool.fact_key AND p.revision=pool.revision
   WHERE p.status='active' AND p.usable AND NOT p.stale AND p.vector_model=$4 AND p.vector_revision=p.revision
     AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
   GROUP BY pool.revision ORDER BY min(pool.distance),pool.revision DESC LIMIT 128`;
}
async function coverage(db: Store, owner: string, agent: string, model: string) {
  if (boundedMode()) return boundedCoverage(db, owner, agent, model);
  const { rows } = await db.query<{ pending: boolean; missing: boolean }>(
    `SELECT
 EXISTS(SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL AND (attempts>0 OR next_attempt_at<=now())) AS pending,
 EXISTS(SELECT 1 FROM memory_projection p WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable
 AND NOT ${completeRevision("$3")}) AS missing`,
    [owner, agent, model],
  );
  return { pending: rows[0].pending, incomplete: rows[0].pending || rows[0].missing };
}
export async function exactKeyCoverage(db: Store, owner: string, agent: string) {
  const model = activeModels.get(db);
  if (!model || !boundedMode()) return null;
  return { scores: new Map<number, number>(), ...(await boundedCoverage(db, owner, agent, model)) };
}
export async function readyForTask(db: Store, owner: string, agent: string) {
  const model = activeModels.get(db);
  if (!model) return false;
  return !(await coverage(db, owner, agent, model)).incomplete;
}
export async function startPgWorker(db: Store, url: string) {
  const modelFingerprint = await preparePg(db, url);
  const stop = new AbortController();
  const wake =
    process.env.MYMUSE_PG_WAKE_ON_COMMIT === "true"
      ? localOutboxWaiter(db, stop.signal)
      : undefined;
  const loop = (async () => {
    let nextTailCheck = 0;
    while (!stop.signal.aborted) {
      let busy = false;
      try {
        if (boundedMode() && performance.now() >= nextTailCheck) {
          const invalid = await db.query(
            "SELECT version FROM memory_bootstrap_state WHERE version=1 AND NOT complete",
          );
          if (invalid.rows.length) await incrementalLegacyScan(db);
          const n = await drainPage(db);
          nextTailCheck = performance.now() + (n === 2048 ? 0 : 2000);
        }
        const scopes = await db.query<{ owner: string; agent_id: string }>(
          `SELECT DISTINCT owner,agent_id FROM memory_outbox WHERE processed_at IS NULL AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) LIMIT 32`,
        );
        for (const row of scopes.rows) {
          if (stop.signal.aborted) break;
          const result = await processOutbox(db, row.owner, row.agent_id, {
            maxEvents: 16,
            modelFingerprint,
            chunkVersion: boundedMode() ? 2 : 1,
            embeddingUrl: url,
          });
          if (result.failed) console.warn("Memory indexing deferred");
          else if (result.processed === 16) busy = true;
        }
      } catch {
        console.warn("Memory index worker unavailable");
      }
      if (wake && !busy) await wake(300);
      else await delay(busy ? 10 : 300, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  return async () => {
    stop.abort();
    await loop;
  };
}
