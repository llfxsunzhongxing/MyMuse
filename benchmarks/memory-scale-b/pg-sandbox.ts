// Schema bootstrap only for disposable local capacity databases.
import assert from "node:assert/strict";
import { createStore } from "../../apps/server/src/db.ts";
import { installFields } from "../../apps/server/src/pg-bounded.ts";

const url = new URL(process.env.MYMUSE_CAPACITY_PG ?? "");
assert(
  url.protocol === "postgresql:" &&
    url.hostname === "127.0.0.1" &&
    url.username === "mymuse_scale_b" &&
    ["25489", "55489"].includes(url.port) &&
    /^\/mymuse_capacity(10k|100k|100kv4|300k|1m)$/.test(url.pathname) &&
    !url.search &&
    !url.hash,
);
export const databaseUrl = url.href;
if (process.argv.includes("--bootstrap")) {
  const db = await createStore({ databaseUrl });
  try {
    await installFields(db);
    await db.query("ALTER TABLE memory_chunks ALTER COLUMN embedding SET STORAGE PLAIN");
    console.log("Prepared " + url.pathname);
  } finally {
    await db.close();
  }
}
