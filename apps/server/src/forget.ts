import { createHash } from "node:crypto";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { rebuildProjection } from "./memory-projection.ts";
import { change, scope } from "./personal.ts";

// Offline maintenance only. Stop API, workers and sidecar before preview and execution.
export async function previewErase(db: Store, owner: string, agentId: string, key: string) {
  scope.parse(agentId);
  change.shape.key.parse(key);
  const { rows } = await db.query<{
    fact_key: string;
    revision: number;
    data: { depends?: { key: string }[]; suspends?: string[] };
  }>(
    "SELECT fact_key,revision,data FROM personal_events WHERE owner=$1 AND agent_id=$2 ORDER BY revision",
    [owner, agentId],
  );
  const links = new Map<string, Set<string>>();
  for (const r of rows) {
    for (const k of [...(r.data.depends ?? []).map((d) => d.key), ...(r.data.suspends ?? [])]) {
      const set = links.get(k) ?? new Set<string>();
      set.add(r.fact_key);
      links.set(k, set);
    }
  }
  if (!rows.some((r) => r.fact_key === key)) throw new AppError("找不到记忆", 404);
  const keys = new Set([key]);
  for (const k of keys) for (const child of links.get(k) ?? []) keys.add(child);
  const revisions = rows.filter((r) => keys.has(r.fact_key)).map((r) => r.revision);
  const expected = rows.at(-1)?.revision ?? 0;
  const targets = [...keys];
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
  const { rows } = await db.query<{ removed: number }>(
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
 DELETE FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND revision=ANY($4::int[])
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
  await rebuildProjection(db, owner, agentId);
  return rows[0];
}
