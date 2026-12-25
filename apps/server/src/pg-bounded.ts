import { createHash } from "node:crypto";
import type { Store } from "./db.ts";
import { tokens } from "./memory-rank.ts";

export function boundedMode() {
  const mode = process.env.MYMUSE_PG_BOUNDED;
  return mode === "on" || mode === "shadow" ? mode : undefined;
}

// Never mix older "key = value" chunks with the page-compatible encoding.
export function publicationModel(fingerprint: string) {
  return boundedMode()
    ? createHash("sha256")
        .update("mymuse-pg/labels-v2:" + fingerprint)
        .digest("hex")
    : fingerprint;
}
export function pgLabel(f: { key: string; value: string; nextStep?: string; due?: string }) {
  return [f.key, f.value, f.nextStep, f.due].filter(Boolean).join(" ");
}
export function directTerms(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase();
  return [
    ...normalized.matchAll(
      /\b[a-z]{2}-\d{4}-\d{5}\b|[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}/g,
    ),
  ].map((m) => "=" + m[0]);
}
export function valueTerm(value: string) {
  return "#" + createHash("sha256").update(value).digest("hex");
}
export function indexTerms(label: string, value: string, businessId?: string) {
  return [
    ...new Set([
      valueTerm(value),
      ...directTerms(label),
      ...directTerms(businessId ?? ""),
      ...tokens(label),
    ]),
  ];
}

// A scoped partial index replaces the per-request full anti-join. A change
// to a certified revision revokes the certificate in the same transaction.
// Only a verified, complete set of chunks can grant it again.
export async function installFields(db: Store) {
  await db.query(
    "ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS embedding vector(512), ADD COLUMN IF NOT EXISTS expected_chunks integer",
  );
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN IF NOT EXISTS vector_model text, ADD COLUMN IF NOT EXISTS vector_revision integer, ADD COLUMN IF NOT EXISTS search_terms text[]",
  );
}

export async function installCoverage(db: Store) {
  await installFields(db);
  await db.query(`
    CREATE TABLE IF NOT EXISTS memory_live_generation(
      owner text NOT NULL, agent_id text NOT NULL, model_fingerprint text NOT NULL,
      generation bigint NOT NULL CHECK(generation>=1), PRIMARY KEY(owner,agent_id,model_fingerprint));
    CREATE TABLE IF NOT EXISTS memory_online_build(
      owner text NOT NULL, agent_id text NOT NULL, model_fingerprint text NOT NULL,
      target bigint NOT NULL CHECK(target>=1), source bigint NOT NULL CHECK(source>=1),
      initial_revision integer NOT NULL, cursor_revision integer NOT NULL DEFAULT 0,
      scanned boolean NOT NULL DEFAULT false, PRIMARY KEY(owner,agent_id,model_fingerprint),
      CHECK(target<>source));
    CREATE INDEX IF NOT EXISTS memory_titles_by_day ON memory_projection(owner,agent_id,valid_from) INCLUDE(fact_key,revision) WHERE usable;
    CREATE INDEX IF NOT EXISTS memory_upstream_by_revision ON memory_dependencies(owner,agent_id,downstream_revision) WHERE relation='depends';
    CREATE INDEX IF NOT EXISTS memory_dependents ON memory_dependencies(owner,agent_id,upstream_key);
    CREATE INDEX IF NOT EXISTS memory_projection_revision ON memory_projection(owner,agent_id,revision);
    CREATE INDEX IF NOT EXISTS memory_unpublished ON memory_projection(owner,agent_id,fact_key)
      WHERE usable AND (vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision);
    CREATE INDEX IF NOT EXISTS memory_published_by_model ON memory_projection(owner,agent_id,vector_model) WHERE usable;
    CREATE INDEX IF NOT EXISTS memory_terms_gin ON memory_projection USING gin(search_terms) WHERE usable;
    CREATE INDEX IF NOT EXISTS memory_mailbox_lookup ON memory_projection(owner,agent_id,fact_key)
      WHERE fact_key ~ '(邮箱|邮件地址)$';
    CREATE INDEX IF NOT EXISTS personal_mailbox_lookup ON personal_events(owner,agent_id,fact_key)
      WHERE fact_key ~ '(邮箱|邮件地址)$';
    CREATE INDEX IF NOT EXISTS personal_business_id ON personal_events(owner,agent_id,lower(data->>'businessId'),revision)
      WHERE data ? 'businessId';
    CREATE INDEX IF NOT EXISTS personal_valid_start ON personal_events(owner,agent_id,lower(valid_time));
    CREATE INDEX IF NOT EXISTS personal_valid_end ON personal_events(owner,agent_id,upper(valid_time)) WHERE upper(valid_time) IS NOT NULL;
    CREATE OR REPLACE FUNCTION mymuse_invalidate_chunk() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='TRUNCATE' THEN
        UPDATE memory_projection SET vector_model=NULL WHERE vector_model IS NOT NULL;
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' AND OLD.generation=coalesce((SELECT generation FROM memory_live_generation
        WHERE owner=OLD.owner AND agent_id=OLD.agent_id AND model_fingerprint=OLD.model_fingerprint FOR SHARE),1) THEN
        UPDATE memory_projection SET vector_model=NULL
        WHERE owner=OLD.owner AND agent_id=OLD.agent_id AND fact_key=OLD.fact_key
          AND vector_revision=OLD.revision AND vector_model=OLD.model_fingerprint;
      END IF;
      IF TG_OP <> 'DELETE' AND NEW.generation=coalesce((SELECT generation FROM memory_live_generation
        WHERE owner=NEW.owner AND agent_id=NEW.agent_id AND model_fingerprint=NEW.model_fingerprint FOR SHARE),1) THEN
        UPDATE memory_projection SET vector_model=NULL
        WHERE owner=NEW.owner AND agent_id=NEW.agent_id AND fact_key=NEW.fact_key
          AND vector_revision=NEW.revision AND vector_model=NEW.model_fingerprint;
      END IF;
      RETURN NULL;
    END $$;
    CREATE OR REPLACE TRIGGER mymuse_guard_chunk
      AFTER INSERT OR DELETE OR UPDATE ON memory_chunks FOR EACH ROW EXECUTE FUNCTION mymuse_invalidate_chunk();
    CREATE OR REPLACE TRIGGER mymuse_guard_truncate
      AFTER TRUNCATE ON memory_chunks FOR EACH STATEMENT EXECUTE FUNCTION mymuse_invalidate_chunk();
  `);
}

export async function boundedCoverage(db: Store, owner: string, agent: string, model: string) {
  const {
    rows: [r],
  } = await db.query<{ pending: boolean; missing: boolean; boundary: boolean }>(
    `
    SELECT EXISTS (SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2
      AND processed_at IS NULL AND (attempts>0 OR next_attempt_at<=statement_timestamp())) AS pending,
      coalesce((SELECT true FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND
        (vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision)
        ORDER BY fact_key LIMIT 1),false)
      OR EXISTS (SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND vector_model<$3)
      OR EXISTS (SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND vector_model>$3) AS missing,
      EXISTS (SELECT 1 FROM memory_bootstrap_state WHERE version=1 AND NOT complete)
      OR EXISTS (SELECT 1 FROM memory_projection_tail JOIN personal_events USING(owner,agent_id,revision)
         WHERE owner=$1 AND agent_id=$2 AND valid_time @> statement_timestamp())
      OR EXISTS (SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND next_boundary<=statement_timestamp())
      OR EXISTS (SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL
        AND operation IN ('scheduled','boundary','recheck') AND (attempts>0 OR next_attempt_at<=statement_timestamp())) AS boundary`,
    [owner, agent, model],
  );
  return {
    pending: r.pending,
    boundary: r.boundary,
    incomplete: r.pending || r.missing || r.boundary,
  };
}
