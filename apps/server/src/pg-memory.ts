import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Store } from "./db.ts";
import { chunkText, processOutbox, type OutboxEvent } from "./memory-projection.ts";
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
async function encode(url: string, texts: string[], query: boolean) {
  const result = await internalJson(url, "/v1/memory/embed", {
    traceId: randomUUID(),
    spiffeId: runtimeSpiffeId(),
    timeoutMs: query ? 3500 : 15000,
    body: { texts, query },
  });
  if (result.status !== 200) throw Error("Embedding unavailable");
  const data = encoded.parse(result.body);
  if (
    data.vectors.length !== texts.length ||
    data.vectors.some((v) => Math.abs(Math.hypot(...v) - 1) > 0.01)
  )
    throw Error("Invalid embeddings");
  return data;
}
export async function preparePg(db: Store, url: string) {
  const { model } = await encode(url, ["model"], false);
  await db.query("ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS embedding vector(512)");
  await db.query(
    "CREATE INDEX IF NOT EXISTS memory_dense_hnsw ON memory_chunks USING hnsw(embedding vector_cosine_ops) WHERE embedding IS NOT NULL",
  );
  await db.query(
    "CREATE INDEX IF NOT EXISTS memory_due_scope ON memory_outbox(next_attempt_at,owner,agent_id) WHERE processed_at IS NULL",
  );
  // Backfill projections predating this model without replaying future timers.
  await db.query(
    `INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
   SELECT p.owner,p.agent_id,p.revision,p.fact_key,'generation','pg:'||$1||':'||p.revision
   FROM memory_projection p WHERE p.usable AND NOT EXISTS (
    SELECT 1 FROM memory_chunks c WHERE c.owner=p.owner AND c.agent_id=p.agent_id
    AND c.fact_key=p.fact_key AND c.revision=p.revision AND c.model_fingerprint=$1
    AND c.generation=1 AND c.embedding IS NOT NULL)
   ON CONFLICT(owner,agent_id,dedupe_key) DO UPDATE SET processed_at=NULL,attempts=0,next_attempt_at=now(),last_error=NULL WHERE memory_outbox.processed_at IS NOT NULL`,
    [model],
  );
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
  const verified = await tx.query(
    "SELECT chunk_no FROM memory_chunks WHERE " +
      key +
      " AND revision=$6 AND embedding IS NOT NULL",
    args,
  );
  if (verified.rows.length !== texts.length) throw Error("Incomplete vector publication");
}
export async function pgSearch(
  db: Store,
  url: string,
  owner: string,
  agent: string,
  query: string,
) {
  const batch = await encode(url, chunkText(query.slice(0, 800)), true);
  return db.transaction(async (tx) => {
    await tx.query("SET LOCAL statement_timeout='3500ms'");
    await tx.query("SET LOCAL hnsw.ef_search=160");
    await tx.query("SET LOCAL hnsw.iterative_scan='strict_order'");
    if (process.env.MYMUSE_RETRIEVAL_BACKEND === "exact")
      await tx.query("SET LOCAL enable_indexscan=off");
    const scores = new Map<number, number>();
    for (const vector of batch.vectors) {
      const { rows } = await tx.query<{ revision: number; score: number }>(
        `SELECT c.revision,1-(c.embedding <=> $1::vector) AS score
 FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
 WHERE c.owner=$2 AND c.agent_id=$3 AND c.model_fingerprint=$4 AND c.generation=1
 AND c.embedding IS NOT NULL AND p.usable AND p.status='active' AND NOT p.stale
 AND p.valid_from<=statement_timestamp() AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
 ORDER BY c.embedding <=> $1::vector LIMIT 128`,
        [JSON.stringify(vector), owner, agent, batch.model],
      );
      for (const row of rows)
        scores.set(row.revision, Math.max(scores.get(row.revision) ?? -1, Number(row.score)));
    }
    const { rows } = await tx.query<{ pending: boolean; missing: boolean }>(
      `SELECT
 EXISTS(SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL AND (attempts>0 OR next_attempt_at<=now())) AS pending,
 EXISTS(SELECT 1 FROM memory_projection p WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable
 AND NOT EXISTS(SELECT 1 FROM memory_chunks c WHERE c.owner=p.owner AND c.agent_id=p.agent_id
 AND c.revision=p.revision AND c.fact_key=p.fact_key AND c.model_fingerprint=$3
 AND c.generation=1 AND c.embedding IS NOT NULL)) AS missing`,
      [owner, agent, batch.model],
    );
    return { scores, pending: rows[0].pending, incomplete: rows[0].pending || rows[0].missing };
  });
}
export async function startPgWorker(db: Store, url: string) {
  const modelFingerprint = await preparePg(db, url);
  const stop = new AbortController();
  const loop = (async () => {
    while (!stop.signal.aborted) {
      try {
        const scopes = await db.query<{ owner: string; agent_id: string }>(
          `SELECT DISTINCT owner,agent_id FROM memory_outbox WHERE processed_at IS NULL AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) LIMIT 32`,
        );
        for (const row of scopes.rows) {
          if (stop.signal.aborted) break;
          const result = await processOutbox(db, row.owner, row.agent_id, {
            maxEvents: 16,
            modelFingerprint,
            embeddingUrl: url,
          });
          if (result.failed) console.warn("Memory indexing deferred");
        }
      } catch {
        console.warn("Memory index worker unavailable");
      }
      await delay(300, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  return async () => {
    stop.abort();
    await loop;
  };
}
