import { channel } from "node:diagnostics_channel";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { AppError } from "./errors.ts";
import { backgroundFailure } from "./log.ts";
import { schemaLock } from "./pg-schema.ts";

const commitTime = channel("mymuse.background.pg.commit");

interface Database {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
  exec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
}

type TransactionRunner = <T>(fn: (tx: Store) => Promise<T>, admitBy?: number) => Promise<T>;

export class Store {
  constructor(
    private readonly db: Database,
    private readonly runTransaction?: TransactionRunner,
    readonly isPostgres = false,
  ) {}
  get supportsTransaction() {
    return Boolean(this.runTransaction);
  }
  transaction<T>(fn: (tx: Store) => Promise<T>, admitBy?: number): Promise<T> {
    if (!this.runTransaction) throw new Error("Nested transactions are not supported");
    return this.runTransaction(fn, admitBy);
  }
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
    return this.db.query<T>(sql, params);
  }
  // Only the local transaction coordinator can supply the bounded clock
  // value. Use the simple protocol for this fixed sequence, never for data.
  async beginLocalEvent(ms: number, release: boolean) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
      throw RangeError("Invalid lock budget");
    await this.db.exec(`${release ? "RELEASE SAVEPOINT local_event;" : ""}
      SELECT set_config('lock_timeout',
        least(${ms}::int,nullif((extract(epoch FROM current_setting('lock_timeout')::interval)*1000)::bigint,0))::text,true);
      SAVEPOINT local_event`);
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

// A timed-out checkout must not start a transaction or leak its late client.
// Other transactions retain the normal pool behavior. A Promise.race alone
// would strand a client when all connections are checked out at expiry.
function checkout(pool: pg.Pool, admitBy?: number) {
  if (admitBy === undefined) return pool.connect();
  const left = Math.floor(admitBy - performance.now());
  const timeout = () => new AppError("等待数据库连接超时，稍后重试。", 503);
  if (!Number.isFinite(left) || left <= 0) return Promise.reject<pg.PoolClient>(timeout());
  return new Promise<pg.PoolClient>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(timeout());
    }, left);
    pool.connect((err, client) => {
      clearTimeout(timer);
      if (err || !client) {
        reject(err ?? new AppError("数据库连接不可用。", 503));
        return;
      }
      if (expired || performance.now() >= admitBy) {
        client.release();
        reject(timeout());
        return;
      }
      resolve(client);
    });
  });
}

export async function createStore(
  options: { dataDir?: string; databaseUrl?: string } = {},
): Promise<Store> {
  let database: Database;
  let runTransaction: TransactionRunner | undefined;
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
    runTransaction = async (fn, admitBy) => {
      const client = await checkout(pool, admitBy);
      // pg.Pool only observes idle clients. A disconnect between two queries
      // of a checked-out transaction must reject it, not crash the server.
      let broken = false;
      const lost = () => {
        broken = true;
      };
      client.on("error", lost);
      try {
        await client.query("BEGIN");
        const tx = new Store({
          query: async <T>(sql: string, params?: unknown[]) =>
            client.query(sql, params) as unknown as Promise<{ rows: T[] }>,
          exec: async (sql) => {
            await client.query(sql);
          },
          close: async () => {},
        });
        const result = await fn(tx);
        const started =
          admitBy !== undefined && commitTime.hasSubscribers ? performance.now() : undefined;
        const committed = await client.query("COMMIT");
        if (committed.command !== "COMMIT") throw Error("Transaction rolled back");
        if (started !== undefined) commitTime.publish(performance.now() - started);
        return result;
      } catch (error) {
        if (!broken) await client.query("ROLLBACK").catch(lost);
        throw error;
      } finally {
        client.off("error", lost);
        client.release(broken);
      }
    };
  } else {
    if (process.env.MYMUSE_EMBEDDED_DB !== "true")
      throw new Error(
        "DATABASE_URL is required. Embedded PostgreSQL is limited to automated tests.",
      );
    if (options.dataDir) await mkdir(dirname(options.dataDir), { recursive: true, mode: 0o700 });
    const testVector = process.env.MYMUSE_TEST_EMBEDDED_VECTOR === "true";
    const embedded = testVector
      ? new PGlite({
          dataDir: options.dataDir,
          extensions: { vector: (await import("@electric-sql/pglite/vector")).vector },
        })
      : new PGlite(options.dataDir);
    await embedded.waitReady;
    if (testVector) await embedded.exec("CREATE EXTENSION IF NOT EXISTS vector");
    database = {
      query: <T>(sql: string, params?: unknown[]) =>
        embedded.query<T>(sql, params) as Promise<{ rows: T[] }>,
      exec: async (sql) => {
        await embedded.exec(sql);
      },
      close: () => embedded.close(),
    };
    runTransaction = (fn) =>
      embedded.transaction((tx) =>
        fn(
          new Store({
            query: async <T>(sql: string, params?: unknown[]) =>
              tx.query(sql, params) as unknown as Promise<{ rows: T[] }>,
            exec: async (sql) => {
              await tx.exec(sql);
            },
            close: async () => {},
          }),
        ),
      );
  }
  // PostgreSQL executes this one simple-query batch as a single implicit
  // transaction. Lock before the first table, including on an empty database.
  await database.exec(`
    ${options.databaseUrl ? schemaLock + ";" : ""}
    CREATE TABLE IF NOT EXISTS records(owner text NOT NULL,kind text NOT NULL,id text NOT NULL,data jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner,kind,id));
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
    CREATE TABLE IF NOT EXISTS memory_projection(
      owner text NOT NULL,
      agent_id text NOT NULL,
      fact_key text NOT NULL,
      revision integer NOT NULL,
      status text NOT NULL,
      layer text NOT NULL,
      valid_from timestamptz NOT NULL,
      valid_until timestamptz,
      known_at timestamptz NOT NULL,
      source text NOT NULL,
      stale boolean NOT NULL DEFAULT false,
      usable boolean NOT NULL DEFAULT false,
      blocked_by text[] NOT NULL DEFAULT '{}',
      content_hash text NOT NULL,
      next_boundary timestamptz,
      projected_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, fact_key)
    );
    CREATE INDEX IF NOT EXISTS memory_projection_visible
      ON memory_projection(owner, agent_id, usable, valid_from, valid_until);
    CREATE INDEX IF NOT EXISTS memory_projection_boundary
      ON memory_projection(owner, agent_id, next_boundary) WHERE next_boundary IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memory_dependencies(
      owner text NOT NULL,
      agent_id text NOT NULL,
      relation text NOT NULL CHECK(relation IN ('depends','suspends')),
      upstream_key text NOT NULL,
      upstream_revision integer NOT NULL,
      downstream_key text NOT NULL,
      downstream_revision integer NOT NULL,
      PRIMARY KEY(owner, agent_id, relation, upstream_key, downstream_key)
    );
    CREATE INDEX IF NOT EXISTS memory_dependencies_downstream
      ON memory_dependencies(owner, agent_id, downstream_key);
    CREATE TABLE IF NOT EXISTS memory_outbox(
      event_id bigserial PRIMARY KEY,
      owner text NOT NULL,
      agent_id text NOT NULL,
      revision integer NOT NULL,
      fact_key text NOT NULL,
      operation text NOT NULL,
      dedupe_key text NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      lease_until timestamptz,
      lease_token text,
      last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      processed_at timestamptz,
      UNIQUE(owner, agent_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS memory_outbox_pending
      ON memory_outbox(owner, agent_id, revision, event_id) WHERE processed_at IS NULL;
    CREATE INDEX IF NOT EXISTS memory_outbox_processed
      ON memory_outbox(owner,agent_id,revision DESC) WHERE processed_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS memory_recheck_key
      ON memory_outbox(owner,agent_id,fact_key) WHERE processed_at IS NULL AND operation='recheck';
    CREATE TABLE IF NOT EXISTS memory_bootstrap_state(
      version int PRIMARY KEY, complete boolean NOT NULL DEFAULT false);
    CREATE TABLE IF NOT EXISTS memory_projection_tail(
      owner text NOT NULL, agent_id text NOT NULL, revision integer NOT NULL,
      PRIMARY KEY(owner,agent_id,revision)
    );
    CREATE TABLE IF NOT EXISTS memory_index_state(
      owner text NOT NULL,
      agent_id text NOT NULL,
      model_fingerprint text NOT NULL,
      chunk_version integer NOT NULL DEFAULT 1,
      generation bigint NOT NULL DEFAULT 1,
      consumed_through_revision integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, model_fingerprint, chunk_version, generation)
    );
    CREATE TABLE IF NOT EXISTS memory_chunks(
      owner text NOT NULL,
      agent_id text NOT NULL,
      model_fingerprint text NOT NULL DEFAULT 'bge-small-zh-v1.5-quantized-256-v1',
      generation bigint NOT NULL DEFAULT 1,
      fact_key text NOT NULL,
      revision integer NOT NULL,
      chunk_no integer NOT NULL,
      content_hash text NOT NULL,
      index_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner, agent_id, model_fingerprint, generation, fact_key, revision, chunk_no)
    );
    ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS model_fingerprint text NOT NULL DEFAULT 'bge-small-zh-v1.5-quantized-256-v1';
    ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 1;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid=c.conrelid
        WHERE t.relname='memory_chunks' AND c.contype='p' AND array_length(c.conkey,1)=7
      ) THEN
        ALTER TABLE memory_chunks DROP CONSTRAINT IF EXISTS memory_chunks_pkey;
        ALTER TABLE memory_chunks ADD PRIMARY KEY(owner, agent_id, model_fingerprint, generation, fact_key, revision, chunk_no);
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS memory_chunks_generation_index_id
      ON memory_chunks(owner, agent_id, model_fingerprint, generation, index_id);
    -- Retraction and erasure cover every model and generation for a fact.
    -- The primary key puts those two unconstrained columns before fact_key.
    CREATE INDEX IF NOT EXISTS memory_chunks_fact_scope
      ON memory_chunks(owner, agent_id, fact_key);
  `);
  return new Store(database, runTransaction, Boolean(options.databaseUrl));
}
