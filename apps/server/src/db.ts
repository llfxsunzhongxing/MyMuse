import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { backgroundFailure } from "./log.ts";

interface Database {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
  exec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
}

export class Store {
  constructor(private readonly db: Database) {}
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
    return this.db.query<T>(sql, params);
  }
  async get<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    id: string,
  ): Promise<T | null> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND id=$3",
      [owner, kind, id],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async list<T = Record<string, unknown>>(owner: string, kind: string): Promise<T[]> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 ORDER BY updated_at DESC,id",
      [owner, kind],
    );
    return result.rows.map((row) => row.data as T);
  }
  async listByGoalId<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    goalId: string,
  ): Promise<T[]> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND data->>'goalId'=$3 ORDER BY updated_at DESC,id",
      [owner, kind, goalId],
    );
    return result.rows.map((row) => row.data as T);
  }
  async listByTaskId<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    taskId: string,
  ): Promise<T[]> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND data->>'taskId'=$3 ORDER BY updated_at DESC,id",
      [owner, kind, taskId],
    );
    return result.rows.map((row) => row.data as T);
  }
  /** Rows of one kind named by id, in the same order `list` returns them. */
  async listByIds<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    ids: readonly string[],
  ): Promise<T[]> {
    if (ids.length === 0) return [];
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND id=ANY($3) ORDER BY updated_at DESC,id",
      [owner, kind, [...ids]],
    );
    return result.rows.map((row) => row.data as T);
  }
  async listByStatus<T = Record<string, unknown>>(
    owner: string,
    kind: string,
    status: string,
  ): Promise<T[]> {
    const result = await this.db.query(
      "SELECT data FROM records WHERE owner=$1 AND kind=$2 AND data->>'status'=$3 ORDER BY updated_at DESC,id",
      [owner, kind, status],
    );
    return result.rows.map((row) => row.data as T);
  }
  async put<T extends { id: string }>(owner: string, kind: string, value: T): Promise<T> {
    await this.db.query(
      "INSERT INTO records(owner,kind,id,data) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(owner,kind,id) DO UPDATE SET data=excluded.data,updated_at=now()",
      [owner, kind, value.id, JSON.stringify(value)],
    );
    return value;
  }
  async remove(owner: string, kind: string, id: string): Promise<void> {
    await this.db.query("DELETE FROM records WHERE owner=$1 AND kind=$2 AND id=$3", [
      owner,
      kind,
      id,
    ]);
  }
  async compareAndSwap<T>(
    owner: string,
    kind: string,
    id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<T | null> {
    const result = await this.db.query(
      "UPDATE records SET data=data || $5::jsonb,updated_at=now() WHERE owner=$1 AND kind=$2 AND id=$3 AND data @> $4::jsonb RETURNING data",
      [owner, kind, id, JSON.stringify(expected), JSON.stringify(patch)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  // Update only the selected checkbox against the current row, preserving concurrent
  // additions, renames, reordering and other milestones' completion state.
  async setMilestoneDone<T>(owner: string, goalId: string, milestoneId: string, done: boolean) {
    const result = await this.db.query(
      `UPDATE records SET data=jsonb_set(data, '{milestones}', (
        SELECT jsonb_agg(CASE WHEN item->>'id'=$3
          THEN item || jsonb_build_object('done', $4::boolean) ELSE item END ORDER BY ordinal)
        FROM jsonb_array_elements(data->'milestones') WITH ORDINALITY AS milestones(item, ordinal)
      )), updated_at=now()
      WHERE owner=$1 AND kind='goals' AND id=$2
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'milestones') item WHERE item->>'id'=$3)
      RETURNING data`,
      [owner, goalId, milestoneId, done],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async insertIfAbsent<T extends { id: string }>(
    owner: string,
    kind: string,
    value: T,
  ): Promise<T | null> {
    const result = await this.db.query(
      "INSERT INTO records(owner,kind,id,data) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING RETURNING data",
      [owner, kind, value.id, JSON.stringify(value)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async scan<T>(kind: string): Promise<{ owner: string; value: T }[]> {
    const result = await this.db.query(
      "SELECT jsonb_build_object('owner',owner,'value',data) AS data FROM records WHERE kind=$1 ORDER BY updated_at ASC",
      [kind],
    );
    return result.rows.map((row) => row.data as { owner: string; value: T });
  }
  async claim<T>(owner: string, id: string, status: string, now: string): Promise<T | null> {
    const result = await this.db.query(
      `UPDATE records AS action SET data=jsonb_set(data,'{status}',$4::jsonb),updated_at=now()
       WHERE owner=$1 AND kind='actions' AND id=$2 AND data->>'status'='awaiting_review'
       AND (data->>'expiresAt')::timestamptz>$3::timestamptz
       AND ($4::jsonb <> '"executing"'::jsonb OR data->>'taskId' IS NULL OR EXISTS (
         SELECT 1 FROM records task WHERE task.owner=action.owner AND task.kind='tasks'
         AND task.id=action.data->>'taskId' AND task.data->>'status' IN ('running','waiting_approval')
       )) RETURNING data`,
      [owner, id, now, JSON.stringify(status)],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  async recoverInterruptedActions(owner?: string): Promise<void> {
    await this.db.query(
      `UPDATE records SET data=data || '{"status":"outcome_unknown","error":"Server restarted during execution. Check the provider before creating another action."}'::jsonb
       WHERE kind='actions' AND data->>'status'='executing' AND ($1::text IS NULL OR owner=$1)`,
      [owner ?? null],
    );
  }
  async take<T>(owner: string, kind: string, id: string): Promise<T | null> {
    const result = await this.db.query(
      "DELETE FROM records WHERE owner=$1 AND kind=$2 AND id=$3 RETURNING data",
      [owner, kind, id],
    );
    return (result.rows[0]?.data as T | undefined) ?? null;
  }
  close(): Promise<void> {
    return this.db.close();
  }
  async updateCredential(owner: string, connectionId: string, secret: string): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE records SET data=jsonb_set(data,'{secret}',$3::jsonb),updated_at=now() WHERE owner=$1 AND kind='credentials' AND id='google' AND data->>'connectionId'=$2 RETURNING data",
      [owner, connectionId, JSON.stringify(secret)],
    );
    return result.rows.length === 1;
  }
}

/** Idle clients can be disconnected by a database restart; without a listener pg's `error` event crashes the process. */
export function createPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (error) => backgroundFailure("postgres pool", error));
  return pool;
}

export async function createStore(
  options: { dataDir?: string; databaseUrl?: string } = {},
): Promise<Store> {
  let database: Database;
  if (options.databaseUrl) {
    const pool = createPool(options.databaseUrl);
    database = {
      query: async <T>(sql: string, params?: unknown[]) =>
        pool.query(sql, params) as unknown as Promise<{ rows: T[] }>,
      exec: async (sql) => {
        await pool.query(sql);
      },
      close: () => pool.end(),
    };
  } else {
    if (process.env.MYMUSE_EMBEDDED_DB !== "true")
      throw new Error(
        "DATABASE_URL is required. Embedded PostgreSQL is limited to automated tests.",
      );
    if (options.dataDir) await mkdir(dirname(options.dataDir), { recursive: true, mode: 0o700 });
    const embedded = new PGlite(options.dataDir);
    await embedded.waitReady;
    database = {
      query: <T>(sql: string, params?: unknown[]) =>
        embedded.query<T>(sql, params) as Promise<{ rows: T[] }>,
      exec: async (sql) => {
        await embedded.exec(sql);
      },
      close: () => embedded.close(),
    };
  }
  await database.query(
    "CREATE TABLE IF NOT EXISTS records(owner text NOT NULL,kind text NOT NULL,id text NOT NULL,data jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner,kind,id))",
  );
  await database.exec(`
    CREATE TABLE IF NOT EXISTS sync_events(
      seq bigserial PRIMARY KEY,
      owner text NOT NULL,
      event_type text NOT NULL,
      payload jsonb NOT NULL,
      trace_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS sync_events_owner_seq ON sync_events(owner, seq);
    CREATE TABLE IF NOT EXISTS calendar_events(
      owner text NOT NULL,
      id uuid NOT NULL,
      title text NOT NULL,
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL,
      time_zone text NOT NULL,
      location text NOT NULL DEFAULT '',
      description text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, id),
      CHECK(ends_at > starts_at)
    );
    CREATE TABLE IF NOT EXISTS memories(
      owner text NOT NULL,
      agent_id text NOT NULL,
      id uuid NOT NULL,
      layer text NOT NULL CHECK(layer IN ('background','task','history')),
      text text NOT NULL,
      source text NOT NULL,
      status text NOT NULL CHECK(status IN ('observed','inferred','stale')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, id)
    );
    CREATE TABLE IF NOT EXISTS handoffs(
      owner text NOT NULL,
      agent_id text NOT NULL,
      last_processed text NOT NULL DEFAULT '',
      files_changed jsonb NOT NULL DEFAULT '[]'::jsonb,
      unfinished jsonb NOT NULL DEFAULT '[]'::jsonb,
      open_conclusions jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id)
    );
    CREATE TABLE IF NOT EXISTS conversation_threads(
      owner text NOT NULL,
      agent_id text NOT NULL,
      id uuid NOT NULL,
      name text NOT NULL,
      is_main boolean NOT NULL DEFAULT false,
      archived boolean NOT NULL DEFAULT false,
      revision bigint NOT NULL DEFAULT 0 CHECK(revision >= 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS conversation_threads_one_main
      ON conversation_threads(owner, agent_id) WHERE is_main;
    CREATE INDEX IF NOT EXISTS conversation_threads_page
      ON conversation_threads(owner, agent_id, archived, updated_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS conversation_snapshots(
      owner text NOT NULL,
      agent_id text NOT NULL,
      thread_id uuid NOT NULL,
      messages jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, thread_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS followup_daily_slot ON records(owner,(data->>'followupSlot'))
    WHERE kind='notifications' AND data ? 'followupSlot';
    CREATE UNIQUE INDEX IF NOT EXISTS actions_one_goal_delivery ON records(owner,(data->'fulfillment'->>'revision'))
    WHERE kind='actions' AND data ? 'fulfillment' AND data->>'status' IN ('executing','outcome_unknown','succeeded');
    CREATE TABLE IF NOT EXISTS personal_events(
      owner text NOT NULL, agent_id text NOT NULL, revision integer NOT NULL,
      fact_key text NOT NULL, valid_time tstzrange NOT NULL,
      known_at timestamptz NOT NULL, data jsonb NOT NULL,
      PRIMARY KEY(owner,agent_id,revision),
      UNIQUE(owner,agent_id,known_at)
    );
    CREATE INDEX IF NOT EXISTS personal_history ON personal_events(owner,agent_id,fact_key,revision DESC);
    CREATE TABLE IF NOT EXISTS thread_memories(
      owner text NOT NULL,
      agent_id text NOT NULL,
      id uuid NOT NULL,
      scope text NOT NULL CHECK(scope IN ('shared','thread')),
      thread_id uuid,
      layer text NOT NULL CHECK(layer IN ('background','task','history')),
      text text NOT NULL,
      source text NOT NULL,
      status text NOT NULL CHECK(status IN ('observed','inferred','stale')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, id),
      CHECK(
        (scope='shared' AND thread_id IS NULL AND layer='background')
        OR (scope='thread' AND thread_id IS NOT NULL AND layer IN ('task','history'))
      )
    );
    CREATE INDEX IF NOT EXISTS thread_memories_scope
      ON thread_memories(owner, agent_id, scope, thread_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS thread_handoffs(
      owner text NOT NULL,
      agent_id text NOT NULL,
      thread_id uuid NOT NULL,
      last_processed text NOT NULL DEFAULT '',
      files_changed jsonb NOT NULL DEFAULT '[]'::jsonb,
      unfinished jsonb NOT NULL DEFAULT '[]'::jsonb,
      open_conclusions jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, thread_id)
    );
    CREATE TABLE IF NOT EXISTS policy_decisions(
      id uuid PRIMARY KEY,
      owner text NOT NULL,
      agent_id text NOT NULL,
      actor_spiffe_id text NOT NULL,
      origin text NOT NULL,
      human_request_id text NOT NULL,
      action text NOT NULL,
      resource text NOT NULL,
      policy_version text NOT NULL,
      level text NOT NULL,
      decision text NOT NULL,
      trace_id text NOT NULL,
      reasons jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS audit_events(
      id uuid PRIMARY KEY,
      owner text NOT NULL,
      agent_id text NOT NULL,
      actor_spiffe_id text NOT NULL,
      origin text NOT NULL,
      human_request_id text NOT NULL,
      action text NOT NULL,
      resource text NOT NULL,
      policy_version text NOT NULL,
      trace_id text NOT NULL,
      result text NOT NULL,
      detail jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS batch_id text;
    CREATE INDEX IF NOT EXISTS audit_events_owner_created ON audit_events(owner, created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_events_owner_batch ON audit_events(owner, batch_id);
    CREATE TABLE IF NOT EXISTS audit_batches(
      owner text NOT NULL,
      id text NOT NULL,
      agent_id text NOT NULL,
      origin text NOT NULL,
      human_request_id text NOT NULL,
      policy_version text NOT NULL,
      trace_id text NOT NULL,
      action_summary jsonb NOT NULL,
      item_count integer NOT NULL,
      first_event_at timestamptz NOT NULL,
      last_event_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, id)
    );
    CREATE INDEX IF NOT EXISTS audit_batches_owner_created
      ON audit_batches(owner, created_at DESC);
    CREATE TABLE IF NOT EXISTS credentials(
      owner text NOT NULL,
      agent_id text NOT NULL,
      id uuid NOT NULL,
      kind text NOT NULL,
      target text NOT NULL,
      ciphertext bytea NOT NULL,
      scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
      expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, id)
    );
  `);
  return new Store(database);
}
