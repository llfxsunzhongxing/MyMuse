import type { Store } from "./db.ts";
import { withSchemaLock } from "./pg-schema.ts";

// The first migration scans old event-only stores. From then on a durable,
// revision-only tail identifies legacy writes and dropped projection rows.
// No original text or durable copy of a forgotten fact key is retained here.
export async function fullLegacyScan(db: Store) {
  await db.query(`WITH winners AS (
    SELECT DISTINCT ON (owner,agent_id,fact_key) owner,agent_id,fact_key,revision
    FROM personal_events WHERE valid_time @> statement_timestamp()
    ORDER BY owner,agent_id,fact_key,revision DESC
  ), repairs AS (
    SELECT w.owner,w.agent_id,w.revision,w.fact_key,'boundary' AS op,now() AS due
    FROM winners w LEFT JOIN memory_projection p USING(owner,agent_id,fact_key)
    WHERE p.revision IS DISTINCT FROM w.revision
    UNION ALL
    SELECT e.owner,e.agent_id,e.revision,e.fact_key,'scheduled',lower(e.valid_time)
    FROM personal_events e WHERE lower(e.valid_time)>statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM memory_outbox o WHERE o.owner=e.owner AND o.agent_id=e.agent_id
        AND o.fact_key=e.fact_key AND o.revision=e.revision AND o.operation='scheduled' AND o.processed_at IS NULL)
  )
  INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key,next_attempt_at)
  SELECT owner,agent_id,revision,fact_key,op,'legacy:'||op||':'||revision,due FROM repairs
  ON CONFLICT(owner,agent_id,dedupe_key) DO UPDATE SET processed_at=NULL,attempts=0,
    next_attempt_at=excluded.next_attempt_at,last_error=NULL WHERE memory_outbox.processed_at IS NOT NULL`);
}

async function install(db: Store) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS memory_bootstrap_state(
      version int PRIMARY KEY, complete boolean NOT NULL DEFAULT false);
    INSERT INTO memory_bootstrap_state(version) VALUES(1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS memory_projection_tail(
      owner text NOT NULL, agent_id text NOT NULL, revision int NOT NULL,
      PRIMARY KEY(owner,agent_id,revision));
    CREATE INDEX IF NOT EXISTS memory_published_globally ON memory_projection(vector_model) WHERE usable;
    -- Missing or disabled capture invalidates the old startup checkpoint.
    UPDATE memory_bootstrap_state SET complete=false WHERE version=1 AND
     (SELECT count(*) FROM pg_trigger WHERE tgenabled IN ('O','A') AND
        ((tgrelid='personal_events'::regclass AND tgname='mymuse_capture_source')
          OR (tgrelid='memory_projection'::regclass AND tgname IN ('mymuse_capture_projection','mymuse_reset_projection'))
          OR (tgrelid='memory_projection_tail'::regclass AND tgname='mymuse_reset_tail'))) <> 4;
    CREATE OR REPLACE FUNCTION mymuse_reset_bootstrap() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE memory_bootstrap_state SET complete=false WHERE version=1;
      RETURN NULL;
    END $$;
    CREATE OR REPLACE FUNCTION mymuse_mark_source() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN
        DELETE FROM memory_projection_tail WHERE owner=OLD.owner AND agent_id=OLD.agent_id AND revision=OLD.revision;
      ELSIF NOT isempty(NEW.valid_time) THEN
        INSERT INTO memory_projection_tail VALUES(NEW.owner,NEW.agent_id,NEW.revision) ON CONFLICT DO NOTHING;
      END IF;
      RETURN NULL;
    END $$;
    CREATE OR REPLACE FUNCTION mymuse_ack_projection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN
        IF EXISTS(SELECT 1 FROM personal_events WHERE owner=OLD.owner AND agent_id=OLD.agent_id AND revision=OLD.revision) THEN
          INSERT INTO memory_projection_tail VALUES(OLD.owner,OLD.agent_id,OLD.revision) ON CONFLICT DO NOTHING;
        END IF;
      ELSE
        DELETE FROM memory_projection_tail WHERE owner=NEW.owner AND agent_id=NEW.agent_id AND revision=NEW.revision;
      END IF;
      RETURN NULL;
    END $$;
    CREATE OR REPLACE TRIGGER mymuse_capture_source AFTER INSERT OR DELETE ON personal_events
      FOR EACH ROW EXECUTE FUNCTION mymuse_mark_source();
    CREATE OR REPLACE TRIGGER mymuse_capture_projection AFTER INSERT OR DELETE OR UPDATE OF revision ON memory_projection
      FOR EACH ROW EXECUTE FUNCTION mymuse_ack_projection();
    CREATE OR REPLACE TRIGGER mymuse_reset_projection AFTER TRUNCATE ON memory_projection
      FOR EACH STATEMENT EXECUTE FUNCTION mymuse_reset_bootstrap();
    CREATE OR REPLACE TRIGGER mymuse_reset_tail AFTER TRUNCATE ON memory_projection_tail
      FOR EACH STATEMENT EXECUTE FUNCTION mymuse_reset_bootstrap();
  `);
}

export async function drainPage(db: Store) {
  // Removing a cursor and scheduling its repairs are one statement. Newer
  // writers retain their own revision even if their key appeared in this page.
  const result = await db.query<{ n: number }>(`WITH page AS (
    SELECT owner,agent_id,revision FROM memory_projection_tail
    ORDER BY owner,agent_id,revision LIMIT 2048 FOR UPDATE SKIP LOCKED
  ), consumed AS (
    DELETE FROM memory_projection_tail t USING page p WHERE
      t.owner=p.owner AND t.agent_id=p.agent_id AND t.revision=p.revision RETURNING t.*
  ), fresh AS MATERIALIZED (
    SELECT e.owner,e.agent_id,e.fact_key,e.revision,e.valid_time
    FROM consumed c JOIN personal_events e USING(owner,agent_id,revision)
  ), winners AS (
    SELECT f.owner,f.agent_id,f.fact_key,w.revision
    FROM (SELECT DISTINCT owner,agent_id,fact_key FROM fresh) f
    CROSS JOIN LATERAL (
      SELECT revision FROM personal_events e WHERE e.owner=f.owner AND e.agent_id=f.agent_id
        AND e.fact_key=f.fact_key AND valid_time @> statement_timestamp()
      ORDER BY revision DESC LIMIT 1
    ) w
  ), repairs AS (
    SELECT w.owner,w.agent_id,w.revision,w.fact_key,'boundary' AS op,now() AS due
    FROM winners w LEFT JOIN memory_projection p USING(owner,agent_id,fact_key)
    WHERE p.revision IS DISTINCT FROM w.revision
    UNION ALL
    SELECT e.owner,e.agent_id,e.revision,e.fact_key,'scheduled',lower(e.valid_time)
    FROM fresh e WHERE lower(e.valid_time)>statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM memory_outbox o WHERE o.owner=e.owner AND o.agent_id=e.agent_id
        AND o.fact_key=e.fact_key AND o.revision=e.revision AND o.operation='scheduled' AND o.processed_at IS NULL)
  )
  ,queued AS (INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key,next_attempt_at)
  SELECT owner,agent_id,revision,fact_key,op,'legacy:'||op||':'||revision,due FROM repairs
  ON CONFLICT(owner,agent_id,dedupe_key) DO UPDATE SET processed_at=NULL,attempts=0,
    next_attempt_at=excluded.next_attempt_at,last_error=NULL WHERE memory_outbox.processed_at IS NOT NULL RETURNING 1)
    SELECT count(*)::int n FROM consumed`);
  return result.rows[0].n;
}

export async function incrementalLegacyScan(db: Store, force = false) {
  await withSchemaLock(db, install);
  const full = await db.transaction(async (tx) => {
    const {
      rows: [state],
    } = await tx.query<{ complete: boolean }>(
      "SELECT complete FROM memory_bootstrap_state WHERE version=1 FOR UPDATE",
    );
    if (state.complete && !force) return false;
    await fullLegacyScan(tx);
    await tx.query("UPDATE memory_bootstrap_state SET complete=true WHERE version=1");
    return true;
  });
  let revisions = 0;
  for (;;) {
    const n = await drainPage(db);
    revisions += n;
    if (n < 2048) return { full, revisions };
  }
}

export async function backfillVectors(db: Store, model: string) {
  // Separate disjoint predicates so each can use the appropriate partial
  // index even on a completely populated million-fact store.
  const missing =
    "(vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision)";
  const {
    rows: [r],
  } = await db.query<{ needed: boolean }>(
    `
    SELECT coalesce((SELECT true FROM memory_projection WHERE usable AND ${missing}
          ORDER BY owner,agent_id,fact_key LIMIT 1),false)
       OR EXISTS(SELECT 1 FROM memory_projection WHERE usable AND vector_model<$1)
       OR EXISTS(SELECT 1 FROM memory_projection WHERE usable AND vector_model>$1) AS needed`,
    [model],
  );
  if (!r.needed) return;
  const pending = [
    missing,
    "vector_model<$1 AND NOT " + missing,
    "vector_model>$1 AND NOT " + missing,
  ].map(
    (where) =>
      "SELECT owner,agent_id,fact_key,revision FROM memory_projection WHERE usable AND " + where,
  );
  await db.query(
    `INSERT INTO memory_outbox(owner,agent_id,revision,fact_key,operation,dedupe_key)
    SELECT p.owner,p.agent_id,p.revision,p.fact_key,'generation','pg:'||$1||':'||p.revision
    FROM (${pending.join(" UNION ALL ")}) p
    ON CONFLICT(owner,agent_id,dedupe_key) DO UPDATE SET processed_at=NULL,attempts=0,next_attempt_at=now(),last_error=NULL
    WHERE memory_outbox.processed_at IS NOT NULL`,
    [model],
  );
}
