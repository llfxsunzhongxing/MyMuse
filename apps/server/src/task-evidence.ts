import type { Store } from "./db.ts";

// Trace a single original revision even if it is moved or completed later.
// Never substitute the next task if the tracked one was forgotten.
export async function taskEvidence(
  db: Pick<Store, "query">,
  owner: string,
  initialRevision: number,
) {
  const { rows } = await db.query<{
    status: string;
    due: Date | null;
    completed: Date | null;
    notice: Date | null;
    sent: Date | null;
    tries: number | null;
    retryAt: Date | null;
    delivery: string | null;
    opened: boolean | null;
    openedAt: Date | null;
    receiptAt: Date | null;
  }>(
    `
  WITH first_goal AS (
    SELECT fact_key FROM personal_events WHERE owner=$1 AND agent_id='default'
      AND revision=$2 AND fact_key LIKE '承诺:%' AND data->>'layer'='goal'
  ), current_goal AS (
    SELECT e.fact_key,e.revision,e.known_at,e.data->>'status' AS status,
      coalesce((e.data->>'completedFrom')::int,e.revision) AS planned
    FROM personal_events e JOIN first_goal USING(fact_key)
    WHERE e.owner=$1 AND e.agent_id='default' AND e.valid_time @> statement_timestamp()
    ORDER BY e.revision DESC LIMIT 1
  ), notices AS (
    SELECT id,data->>'topic' AS topic,(data->>'goalRevision')::int AS rev,
      (data->>'createdAt')::timestamptz AS created FROM records
    WHERE owner=$1 AND kind='notifications' AND data->>'topic'=(SELECT fact_key FROM first_goal)
  ), deliveries AS (
    SELECT id,data FROM records WHERE owner=$1 AND kind='push-log'
  )
  SELECT g.status,(e.data->>'due')::timestamptz AS due,
    CASE WHEN g.status='done' THEN g.known_at END AS completed,
    n.created AS notice, CASE WHEN coalesce((p.data->>'tries')::int,1)>0 THEN to_timestamp((p.data->>'created')::double precision/1000) END AS sent,
    (p.data->>'tries')::int AS tries,
    CASE WHEN p.data->>'status'='queued' THEN to_timestamp((p.data->>'nextAt')::double precision/1000) END AS "retryAt",
    p.data->>'status' AS delivery,(p.data->>'opened')::boolean AS opened,
    to_timestamp((p.data->>'openedAt')::double precision/1000) AS "openedAt",
    to_timestamp((p.data->>'receiptAt')::double precision/1000) AS "receiptAt"
  FROM current_goal g
  LEFT JOIN personal_events e ON e.owner=$1 AND e.agent_id='default' AND e.fact_key=g.fact_key AND e.revision=g.planned
  LEFT JOIN notices n ON n.topic=g.fact_key AND n.rev=g.planned
  LEFT JOIN deliveries p ON p.id=encode(sha256(convert_to((p.data->>'device') || '/' || n.id,'UTF8')),'hex')
  ORDER BY n.created,p.id`,
    [owner, initialRevision],
  );
  if (!rows.length) return null;
  const { status, due, completed } = rows[0];
  return {
    status,
    due,
    completed,
    reminders: rows
      .filter((r) => r.notice)
      .map(({ notice, sent, tries, retryAt, delivery, opened, openedAt, receiptAt }) => ({
        notice,
        sent,
        tries,
        retryAt,
        delivery,
        opened: !!opened,
        openedAt,
        receiptAt,
        sentAfterCompletion: !!(sent && completed && sent > completed),
      })),
  };
}
