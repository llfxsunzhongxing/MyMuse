import { createHash } from "node:crypto";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { refreshErasedKeys } from "./memory-projection.ts";
import { change, scope } from "./personal.ts";

// Offline maintenance only. Stop API, workers and sidecar before preview and execution.
export async function previewErase(db: Store, owner: string, agentId: string, key: string) {
  scope.parse(agentId);
  change.shape.key.parse(key);
  // Scan only dependency links in stable revision pages, never the full
  // history or message bodies. All rows of a key (including superseded
  // links) matter for physical erasure. The deletion checks the same fence.
  const {
    rows: [fence],
  } = await db.query<{ revision: number }>(
    `
    SELECT max(revision) AS revision FROM personal_events
    WHERE owner=$1 AND agent_id=$2 HAVING bool_or(fact_key=$3)`,
    [owner, agentId, key],
  );
  if (!fence) throw new AppError("找不到记忆", 404);
  const expected = fence.revision;
  const links = new Map<string, Set<string>>();
  let after = 0;
  while (after < expected) {
    const page = await db.query<{
      revision: number;
      fact_key: string;
      dependencies: { key: string }[] | null;
      suspends: string[] | null;
    }>(
      `
      SELECT fact_key,revision,data->'depends' dependencies,data->'suspends' suspends
      FROM personal_events WHERE owner=$1 AND agent_id=$2 AND revision>$3 AND revision<=$4
       AND (jsonb_array_length(data->'depends')>0 OR jsonb_array_length(data->'suspends')>0)
      ORDER BY revision LIMIT 1024`,
      [owner, agentId, after, expected],
    );
    for (const row of page.rows) {
      for (const ref of [...(row.dependencies ?? []).map((d) => d.key), ...(row.suspends ?? [])]) {
        const group = links.get(ref) ?? new Set<string>();
        group.add(row.fact_key);
        links.set(ref, group);
      }
      after = row.revision;
    }
    if (page.rows.length < 1024) break;
  }
  const keys = new Set([key]);
  for (const k of keys) for (const child of links.get(k) ?? []) keys.add(child);
  const targets = [...keys];
  const affected = await db.query<{ revision: number }>(
    `
    SELECT revision FROM personal_events WHERE owner=$1 AND agent_id=$2
      AND revision<=$3 AND fact_key=ANY($4::text[]) ORDER BY revision`,
    [owner, agentId, expected, targets],
  );
  const revisions = affected.rows.map((r) => r.revision);
  const version = createHash("sha256")
    .update(JSON.stringify([owner, agentId, targets, revisions, expected]))
    .digest("hex");
  return { targets, revisions, expected, version };
}

export async function erase(
  db: Store,
  owner: string,
  agentId: string,
  key: string,
  version: string,
) {
  const plan = await previewErase(db, owner, agentId, key);
  if (plan.version !== version) throw new AppError("删除预览已变化", 409);
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ removed: number }>(
      `
 WITH marker AS (
 INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT $1,$2,$3::int+1,'','empty'::tstzrange,greatest(clock_timestamp(),max(known_at)+interval '1 millisecond'),$7::jsonb
 FROM personal_events WHERE owner=$1 AND agent_id=$2 HAVING max(revision)=$3
 ON CONFLICT DO NOTHING RETURNING revision
 ), wiped AS (
 DELETE FROM personal_events WHERE owner=$1 AND agent_id=$2 AND revision=ANY($4::int[]) AND EXISTS(SELECT 1 FROM marker) RETURNING revision
 ), notices AS (
 DELETE FROM records WHERE owner=$1 AND EXISTS(SELECT 1 FROM marker) AND
 ((kind='notifications' AND $2='default' AND data->>'topic'=ANY($5::text[]))
 OR (kind='memory-helpful' AND id=ANY($6::text[])))
 ), chunks AS (
 DELETE FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND fact_key=ANY($5::text[])
   AND EXISTS(SELECT 1 FROM marker)
 ), projection AS (
 DELETE FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND fact_key=ANY($5::text[])
   AND EXISTS(SELECT 1 FROM marker)
 ), queued AS (
 DELETE FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND fact_key=ANY($5::text[])
   AND EXISTS(SELECT 1 FROM marker)
 )
 SELECT count(*)::int removed FROM wiped`,
      [
        owner,
        agentId,
        plan.expected,
        plan.revisions,
        plan.targets,
        plan.revisions.map((r) => agentId + ":" + r),
        JSON.stringify({
          excluded: plan.targets
            .filter((k) => /^(承诺|偏好):[a-f0-9]{24}$/.test(k))
            .map((k) => createHash("sha256").update(k).digest("hex")),
        }),
      ],
    );
    if (rows[0].removed !== plan.revisions.length) throw new AppError("删除预览已变化", 409);
    await refreshErasedKeys(tx, owner, agentId, plan.targets, plan.expected + 1);
    return rows[0];
  });
}
