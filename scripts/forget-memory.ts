import { execFileSync } from "node:child_process";
import { createPool, Store } from "../apps/server/src/db.ts";
import { erase, previewErase } from "../apps/server/src/forget.ts";

const key = process.env.MYMUSE_FORGET_KEY;
const agent = process.env.MYMUSE_FORGET_AGENT ?? "default";
if (!key || !process.env.DATABASE_URL) throw Error("Set MYMUSE_FORGET_KEY and DATABASE_URL");
const pool = createPool(process.env.DATABASE_URL);
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("LOCK TABLE personal_events IN SHARE ROW EXCLUSIVE MODE NOWAIT");
  const clientDb = {
    query: async <T>(sql: string, args?: unknown[]) => ({
      rows: (await client.query(sql, args)).rows as T[],
    }),
    exec: async (sql: string) => {
      await client.query(sql);
    },
    close: async () => {},
  };
  const db = new Store(clientDb, async (fn) => {
    await client.query("SAVEPOINT mymuse_memory_projection");
    try {
      const result = await fn(new Store(clientDb));
      await client.query("RELEASE SAVEPOINT mymuse_memory_projection");
      return result;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT mymuse_memory_projection");
      throw error;
    }
  });
  const plan = await previewErase(db, "local-user", agent, key);
  const path = process.env.MYMUSE_VECTOR_INDEX;
  const target = new URL(process.env.DATABASE_URL);
  const { createHash } = await import("node:crypto");
  const confirm = createHash("sha256")
    .update(JSON.stringify([plan.version, path, target.host, target.pathname]))
    .digest("hex");
  if (process.argv.length === 2)
    console.log(
      JSON.stringify(
        {
          targets: plan.targets,
          versions: plan.revisions.length,
          clearEntireVectorCache: path ?? false,
          confirm,
        },
        null,
        2,
      ),
    );
  else {
    if (
      process.argv.length !== 4 ||
      process.argv[2] !== "--offline-confirm" ||
      process.argv[3] !== confirm
    )
      throw Error("Preview again");
    if (!path && process.env.MYMUSE_NO_DISK_INDEX !== "true")
      throw Error("Specify sidecar index path or explicitly confirm no disk index");
    if (path)
      execFileSync(process.env.PYTHON_BIN ?? "python", ["-B", "scripts/clear-vector-cache.py"], {
        stdio: "inherit",
      });
    const result = await erase(db, "local-user", agent, key, plan.version);
    await client.query("COMMIT");
    console.log(result);
  }
} finally {
  await client.query("ROLLBACK");
  client.release();
  await pool.end();
}
