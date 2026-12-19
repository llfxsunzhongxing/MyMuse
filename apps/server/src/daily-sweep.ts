import type { Store } from "./db.ts";

// A sample means both sweeps returned. Delivery outcomes are counted separately.
export async function recordDailySweep(db: Store, now = Date.now()) {
  const slot = Math.floor(now / 300_000);
  const start =
    (await db.insertIfAbsent("system", "daily-start", { id: "v1", slot })) ??
    (await db.get<{ slot: number }>("system", "daily-start", "v1"));
  if (!start || slot < start.slot || slot >= start.slot + 7 * 288) return;
  await db.insertIfAbsent("system", "daily-sweep", { id: String(slot), slot });
}

// Report only closed five-minute windows within the same seven local dates as the diary.
// Reconstruct the schedule as known at each deadline, not as edited afterward.
export async function sweepGaps(db: Pick<Store, "query">, now = Date.now()) {
  const { rows } = await db.query<{
    start: Date;
    end: Date;
    minutes: number;
    due: number;
    withNotice: number;
  }>(
    `
 WITH bounds AS (
   SELECT (data->>'slot')::bigint AS start_slot FROM records
   WHERE owner='system' AND kind='daily-start' AND id='v1'
 ), diary AS (
   SELECT min((known_at AT TIME ZONE 'Asia/Shanghai')::date) AS day
   FROM personal_events WHERE owner='local-user' AND agent_id='default'
   AND fact_key LIKE '承诺:%' AND data->>'layer'='goal'
 ), missing AS (
   SELECT n,n-row_number() OVER (ORDER BY n) AS grp
   FROM bounds b CROSS JOIN diary d CROSS JOIN LATERAL
     generate_series(b.start_slot,least(b.start_slot+2015,$1::bigint-1)) AS slots(n)
   WHERE (to_timestamp(n*300) AT TIME ZONE 'Asia/Shanghai')::date BETWEEN d.day AND d.day+6
   AND NOT EXISTS (SELECT 1 FROM records r WHERE r.owner='system' AND r.kind='daily-sweep' AND r.id=n::text)
 ), gaps AS (
   SELECT to_timestamp(min(n)*300) AS lo,to_timestamp((max(n)+1)*300) AS hi,
     (count(*)*5)::int AS minutes FROM missing GROUP BY grp
 ), plans AS (
   SELECT fact_key,revision,known_at,valid_time,(data->>'due')::timestamptz AS due
   FROM personal_events WHERE owner='local-user' AND agent_id='default' AND fact_key LIKE '承诺:%'
   AND data->>'layer'='goal' AND data->>'status'='active' AND data ? 'due'
 )
 SELECT g.lo AS "start",g.hi AS "end",g.minutes,count(p.revision)::int AS due,
   count(p.revision) FILTER(WHERE EXISTS(
      SELECT 1 FROM records r WHERE r.owner='local-user' AND r.kind='notifications'
      AND r.data->>'topic'=p.fact_key AND r.data->>'goalRevision'=p.revision::text
      AND (r.data->>'createdAt')::timestamptz>=p.due
   ))::int AS "withNotice"
 FROM gaps g LEFT JOIN plans p ON p.due>=g.lo AND p.due<g.hi
 AND p.known_at<=p.due AND p.valid_time @> p.due
 AND NOT EXISTS (SELECT 1 FROM personal_events e WHERE e.owner='local-user' AND e.agent_id='default'
   AND e.fact_key=p.fact_key AND e.revision>p.revision AND e.valid_time @> p.due AND e.known_at<=p.due)
 GROUP BY g.lo,g.hi,g.minutes ORDER BY g.lo`,
    [Math.floor(now / 300000)],
  );
  return rows;
}
