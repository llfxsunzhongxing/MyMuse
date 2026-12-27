// Only hash local source bytes. Do not print environment, paths, or payloads.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Store } from "../../apps/server/src/db.ts";
import { planForScope } from "../../apps/server/src/pg-memory.ts";

export async function retrievalDigest() {
  const sha = createHash("sha256");
  for (const path of [
    "db",
    "pg-schema",
    "pg-bootstrap",
    "pg-bounded",
    "pg-lookup",
    "read-constraints",
    "read-order",
    "read-cues",
    "pg-memory",
    "outbox-wake",
    "reference-continuation",
    "memory-projection",
    "memory-write-queue",
    "goal-receipts",
    "memory-rank",
    "personal",
    "suggest",
    "memory-judge",
    "collection-policy",
    "disclosure-policy",
    "presence-policy",
    "requirement-policy",
  ]) {
    const code = await readFile(
      new URL("../../apps/server/src/" + path + ".ts", import.meta.url),
      "utf8",
    );
    sha.update(path + "\0" + code.replaceAll("\r\n", "\n") + "\0");
  }
  return sha.digest("hex");
}

export async function provenance(db: Store, owner: string, scope: string, model: string) {
  const run = process.env.MYMUSE_BENCH_REVISION;
  const { probes, exact, allowWidening } = await planForScope(db, owner, scope, model);
  const rows = await db.query<{ pg: string; vector: string }>(
    "SELECT current_setting('server_version_num') pg, extversion vector FROM pg_extension WHERE extname='vector'",
  );
  const candidates = Number(process.env.MYMUSE_PG_CANDIDATES ?? 128);
  return {
    revision: run && /^[a-f0-9]{40}$/.test(run) ? run : null,
    searchHash: await retrievalDigest(),
    node: process.versions.node,
    pg: rows.rows[0].pg,
    vector: rows.rows[0].vector,
    backend: process.env.MYMUSE_PG_INDEX === "ivfflat" ? "ivfflat" : "hnsw",
    probes,
    exact,
    wakeOnCommit: process.env.MYMUSE_PG_WAKE_ON_COMMIT === "true",
    allowWidening,
    candidates: [64, 96, 128, 256].includes(candidates) ? candidates : 128,
  };
}
