// Same-model generation rebuild. The active generation continues serving
// writes. Only a fully compared copy can replace it. A different embedding
// model needs its own re-encoding and cannot be activated by this API.
import type { Store } from "./db.ts";
import { boundedCoverage, boundedMode } from "./pg-bounded.ts";

export type GenerationTarget = {
  owner: string;
  agent: string;
  model: string;
  generation: number;
  previous?: number;
};
type Build = {
  source: string;
  target: string;
  initial_revision: number;
  cursor_revision: number;
  scanned: boolean;
};

export async function servingGeneration(db: Store, owner: string, agent: string, model: string) {
  const result = await db.query<{ generation: string }>(
    `SELECT generation FROM memory_live_generation
    WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 FOR SHARE`,
    [owner, agent, model],
  );
  return Number(result.rows[0]?.generation ?? 1);
}

function params({ owner, agent, model, generation }: GenerationTarget) {
  if (
    !boundedMode() ||
    !owner ||
    !agent ||
    !/^[a-f0-9]{64}$/.test(model) ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw Error("Invalid online build target");
  return [owner, agent, model, generation];
}

// Avoid lock-order inversions between a resumed page, publication and
// disposal. Readers and normal writers do not acquire this advisory lock.
async function serializeBuild(db: Store, t: GenerationTarget) {
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
    'mymuse:rebuild:'||jsonb_build_array($1::text,$2::text,$3::text)::text,0))`,
    params(t).slice(0, 3),
  );
  if (
    t.previous !== undefined &&
    t.previous !== (await servingGeneration(db, t.owner, t.agent, t.model))
  )
    throw Error("Unexpected active generation");
}

async function locked(db: Store, t: GenerationTarget) {
  const {
    rows: [build],
  } = await db.query<Build>(
    `SELECT * FROM memory_online_build
    WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND target=$4 FOR UPDATE`,
    params(t),
  );
  if (!build || Number(build.source) !== (await servingGeneration(db, t.owner, t.agent, t.model)))
    throw Error("Build is not current");
  return build;
}

export async function beginCopy(db: Store, t: GenerationTarget) {
  const args = params(t);
  return db.transaction(async (tx) => {
    await serializeBuild(tx, t);
    await tx.query(
      `INSERT INTO memory_live_generation(owner,agent_id,model_fingerprint,generation)
      VALUES($1,$2,$3,1) ON CONFLICT DO NOTHING`,
      args.slice(0, 3),
    );
    const current = await servingGeneration(tx, t.owner, t.agent, t.model);
    if (current === t.generation) throw Error("Cannot overwrite the active generation");
    if ((await boundedCoverage(tx, t.owner, t.agent, t.model)).incomplete)
      throw Error("Source unavailable");
    // Store revisions rather than fact names. A cursor must not retain a
    // deleted name, nor move backwards if the original key disappears.
    await tx.query(
      `INSERT INTO memory_online_build(owner,agent_id,model_fingerprint,target,source,initial_revision)
      SELECT $1,$2,$3,$4,$5,coalesce(max(revision),0)
      FROM personal_events WHERE owner=$1 AND agent_id=$2
      ON CONFLICT DO NOTHING`,
      [...args, current],
    );
    return locked(tx, t);
  });
}

// Replaying deltas by comparing the current live keys covers changes to older
// dependencies and clock-only boundary events as well as revision increments.
// A full comparison after paging also repairs duplicate, partial or orphaned
// shadow publications without buffering the corpus in Node.
const delta = `WITH live AS (
    SELECT c.fact_key,c.revision,c.chunk_no,c.content_hash,c.expected_chunks,c.index_id,c.embedding
    FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
    WHERE c.owner=$1 AND c.agent_id=$2 AND c.model_fingerprint=$3 AND c.generation=$5
      AND p.usable AND p.vector_model=$3 AND p.vector_revision=p.revision
  ), shadow AS (
    SELECT fact_key,revision,chunk_no,content_hash,expected_chunks,index_id,embedding FROM memory_chunks
    WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND generation=$4
  )
  SELECT DISTINCT coalesce(l.fact_key,s.fact_key) AS fact_key
  FROM live l FULL JOIN shadow s USING(fact_key,revision,chunk_no)
  WHERE l.fact_key IS NULL OR s.fact_key IS NULL
    OR l.content_hash IS DISTINCT FROM s.content_hash OR l.index_id IS DISTINCT FROM s.index_id
    OR l.expected_chunks IS DISTINCT FROM s.expected_chunks OR l.embedding IS DISTINCT FROM s.embedding
  LIMIT $6`;

export async function copyPage(db: Store, t: GenerationTarget, limit = 256) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 2048) throw Error("Invalid page size");
  return db.transaction(async (tx) => {
    await serializeBuild(tx, t);
    const build = await locked(tx, t);
    const args = [...params(t), Number(build.source)];
    let keys: string[],
      cursor = build.cursor_revision;
    if (!build.scanned) {
      const page = await tx.query<{ fact_key: string; revision: number }>(
        `SELECT fact_key,revision FROM memory_projection
        WHERE owner=$1 AND agent_id=$2 AND usable AND revision>$3 AND revision<=$4
        ORDER BY revision LIMIT $5`,
        [t.owner, t.agent, cursor, build.initial_revision, limit],
      );
      cursor = page.rows.at(-1)?.revision ?? cursor;
      keys = page.rows.map((r) => r.fact_key);
      await tx.query(
        `UPDATE memory_online_build SET cursor_revision=$5,scanned=$6
        WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND target=$4`,
        [...params(t), cursor, keys.length < limit],
      );
    } else {
      if ((await boundedCoverage(tx, t.owner, t.agent, t.model)).incomplete)
        throw Error("Wait for live consumers");
      keys = (await tx.query<{ fact_key: string }>(delta, [...args, limit])).rows.map(
        (r) => r.fact_key,
      );
    }
    if (keys.length) {
      await tx.query(
        `DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2
        AND model_fingerprint=$3 AND generation=$4 AND fact_key=ANY($5::text[])`,
        [...params(t), keys],
      );
      await tx.query(
        `INSERT INTO memory_chunks(owner,agent_id,model_fingerprint,generation,
            fact_key,revision,chunk_no,content_hash,index_id,embedding,expected_chunks)
        SELECT c.owner,c.agent_id,c.model_fingerprint,$4,c.fact_key,c.revision,c.chunk_no,
            c.content_hash,c.index_id,c.embedding,c.expected_chunks
        FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
        WHERE c.owner=$1 AND c.agent_id=$2 AND c.model_fingerprint=$3 AND c.generation=$5
          AND c.fact_key=ANY($6::text[]) AND p.usable AND p.vector_model=$3
          AND p.vector_revision=p.revision`,
        [...args, keys],
      );
    }
    return {
      cursor,
      copied: keys.length,
      replay: build.scanned,
      ready: build.scanned && !keys.length,
    };
  });
}

export async function publishCopy(db: Store, t: GenerationTarget) {
  return db.transaction(async (tx) => {
    await serializeBuild(tx, t);
    const build = await locked(tx, t);
    if (!build.scanned) throw Error("Unfinished build");
    const args = params(t);
    // Serialize publication with consumers. A fact written during the
    // comparison still has an unacknowledged event. After the switch that
    // consumer will acquire the new pointer, never write back into the old one.
    await tx.query(
      `SELECT generation FROM memory_live_generation
      WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 FOR UPDATE`,
      args.slice(0, 3),
    );
    if ((await boundedCoverage(tx, t.owner, t.agent, t.model)).incomplete)
      throw Error("Source unavailable");
    if ((await tx.query(delta, [...args, Number(build.source), 1])).rows.length)
      throw Error("Reconcile changes before switching");
    const {
      rows: [stats],
    } = await tx.query<{ expected: number; verified: number; revision: number }>(
      `
      SELECT (SELECT count(*)::int FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable) expected,
       (SELECT count(*)::int FROM (
           SELECT fact_key,revision FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND generation=$4
           GROUP BY fact_key,revision
           HAVING count(*)=count(embedding) AND count(*)=count(expected_chunks)
              AND min(expected_chunks)=count(*) AND max(expected_chunks)=count(*)
              AND min(chunk_no)=0 AND max(chunk_no)=count(*)-1
         ) complete) verified,
       (SELECT coalesce(max(revision),0) FROM personal_events WHERE owner=$1 AND agent_id=$2) revision`,
      args,
    );
    if (stats.expected !== stats.verified) throw Error("Incomplete generation");
    if ((await boundedCoverage(tx, t.owner, t.agent, t.model)).incomplete)
      throw Error("Source changed");
    const switched = await tx.query(
      `UPDATE memory_live_generation SET generation=$4
      WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND generation=$5 RETURNING generation`,
      [...args, Number(build.source)],
    );
    if (switched.rows.length !== 1) throw Error("Lost generation lock");
    await tx.query(
      `INSERT INTO memory_index_state(owner,agent_id,model_fingerprint,generation,chunk_version,consumed_through_revision)
      VALUES($1,$2,$3,$4,2,$5) ON CONFLICT(owner,agent_id,model_fingerprint,chunk_version,generation)
      DO UPDATE SET consumed_through_revision=excluded.consumed_through_revision,updated_at=now()`,
      [...args, stats.revision],
    );
    await tx.query(
      `DELETE FROM memory_online_build WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND target=$4`,
      args,
    );
    return { ...stats, previous: Number(build.source), active: t.generation };
  });
}

// Discard only an inactive generation in bounded transactions. Interrupted
// pruning can be resumed. No personal event or serving chunk is removed.
export async function retirePage(db: Store, t: GenerationTarget, limit = 1024) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4096) throw Error("Invalid retirement page");
  const args = params(t);
  return db.transaction(async (tx) => {
    await serializeBuild(tx, t);
    if ((await servingGeneration(tx, t.owner, t.agent, t.model)) === t.generation)
      throw Error("Cannot remove the active generation");
    const running = await tx.query(
      "SELECT target FROM memory_online_build WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND target=$4",
      args,
    );
    if (running.rows.length) throw Error("Generation is being built");
    const result = await tx.query<{ removed: number }>(
      `WITH page AS (
        SELECT ctid FROM memory_chunks WHERE owner=$1 AND agent_id=$2
          AND model_fingerprint=$3 AND generation=$4 LIMIT $5 FOR UPDATE
      ), gone AS (
        DELETE FROM memory_chunks c USING page p WHERE c.ctid=p.ctid AND c.owner=$1
          AND c.agent_id=$2 AND c.model_fingerprint=$3 AND c.generation=$4 RETURNING 1
      ) SELECT count(*)::int removed FROM gone`,
      [...args, limit],
    );
    const removed = result.rows[0].removed;
    if (removed < limit)
      await tx.query(
        `DELETE FROM memory_index_state WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND chunk_version=2 AND generation=$4`,
        args,
      );
    return { removed, done: removed < limit };
  });
}

export async function cancelCopy(db: Store, t: GenerationTarget) {
  return db.transaction(async (tx) => {
    await serializeBuild(tx, t);
    const build = await locked(tx, t);
    await tx.query(
      "DELETE FROM memory_online_build WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3 AND target=$4",
      params(t),
    );
    return { discarded: Number(build.target), active: Number(build.source) };
  });
}
