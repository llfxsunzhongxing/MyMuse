// Aggregate only. Never emit task text, calendar content, tokens or device identifiers.

import { Client } from "pg";
import { sweepGaps } from "../apps/server/src/daily-sweep.ts";
import { taskEvidence } from "../apps/server/src/task-evidence.ts";

const url = new URL(process.env.DATABASE_URL);
if (url.hostname !== "127.0.0.1" || url.port !== "55487" || url.pathname !== "/mymuse")
  throw Error("Expected MyMuse daily database");
const db = new Client({
  connectionString: url.href,
  connectionTimeoutMillis: 5000,
  statement_timeout: 8000,
});
await db.connect();
try {
  const {
    rows: [state],
  } = await db.query(`
    SELECT count(*) filter(where kind='push-device')::int AS devices,
      count(*) filter(where kind='credentials' and id='google' and data->>'secret' is not null)::int AS calendars
    FROM records WHERE owner='local-user' AND kind IN ('push-device','credentials')`);
  const { rows } = await db.query(`
    WITH goals AS (
     SELECT (known_at AT TIME ZONE 'Asia/Shanghai')::date AS d, data->>'status' AS status, data ? 'due' AS planned
     FROM personal_events WHERE owner='local-user' AND agent_id='default' AND fact_key LIKE '承诺:%' AND data->>'layer'='goal'
    ), days AS (
      SELECT min(d)+i AS d FROM goals CROSS JOIN generate_series(0,6) AS i
      GROUP BY i HAVING min(d)+i <= (now() AT TIME ZONE 'Asia/Shanghai')::date
    ), bounds AS (
      SELECT (data->>'slot')::bigint AS first_slot FROM records
      WHERE owner='system' AND kind='daily-start' AND id='v1'
    ), windows AS (
      SELECT (to_timestamp(s.n*300) AT TIME ZONE 'Asia/Shanghai')::date AS d,
        count(*)::int AS expected, count(r.id)::int AS observed
      FROM bounds b CROSS JOIN LATERAL generate_series(b.first_slot,
        least(b.first_slot+2015,floor(extract(epoch FROM now())/300)::bigint-1)) AS s(n)
      LEFT JOIN records r ON r.owner='system' AND r.kind='daily-sweep' AND r.id=s.n::text
      GROUP BY 1
    ), reminders AS (
      SELECT ((data->>'createdAt')::timestamptz AT TIME ZONE 'Asia/Shanghai')::date AS d,
        count(*)::int AS notices FROM records WHERE owner='local-user' AND kind='notifications'
        AND data->>'topic' LIKE '承诺:%' GROUP BY 1
    ), operations AS (
      SELECT d, count(*) FILTER(WHERE status='active' AND planned)::int AS plans,
        count(*) FILTER(WHERE status='done')::int AS completed FROM goals GROUP BY d
    ), pushes AS (
      SELECT (to_timestamp((data->>'created')::double precision/1000) AT TIME ZONE 'Asia/Shanghai')::date AS d,
        count(*) FILTER(WHERE coalesce((data->>'tries')::int,1)>0)::int AS attempts,
        count(*) FILTER(WHERE data->>'status'='queued')::int AS queued,
        count(*) FILTER(WHERE data->>'status'='unknown')::int AS uncertain,
        count(*) FILTER(WHERE data->>'status'='cancelled')::int AS cancelled,
        count(*) FILTER(WHERE data->>'status'='accepted')::int AS accepted,
        count(*) FILTER(WHERE data->>'opened'='true')::int AS opened,
        count(*) FILTER(WHERE data->>'status' ='failed')::int AS failed,
        count(*) FILTER(WHERE data->>'status' IN ('queued','sending','ticket'))::int AS pending
      FROM records WHERE owner='local-user' AND kind='push-log' GROUP BY 1
    ) SELECT days.d::text AS day, coalesce(plans,0) AS plans, coalesce(completed,0) AS completed,
      coalesce(attempts,0) AS attempts, coalesce(accepted,0) AS accepted, coalesce(opened,0) AS opened,
      coalesce(queued,0) AS queued, coalesce(uncertain,0) AS uncertain, coalesce(cancelled,0) AS cancelled,
      coalesce(failed,0) AS failed, coalesce(pending,0) AS pending
      ,coalesce(notices,0) AS notices, observed AS "observedWindows", expected-observed AS "missingWindows"
    FROM days LEFT JOIN operations USING(d) LEFT JOIN pushes USING(d)
    LEFT JOIN windows USING(d) LEFT JOIN reminders USING(d) ORDER BY days.d`);
  const health = await fetch("http://127.0.0.1:8787/api/health", {
    signal: AbortSignal.timeout(5000),
  })
    .then((r) => r.json())
    .catch(() => null);
  console.log(
    JSON.stringify({
      ...state,
      gaps: await sweepGaps(db),
      firstTask: process.env.MYMUSE_TRACK_REVISION
        ? await taskEvidence(db, "local-user", Number(process.env.MYMUSE_TRACK_REVISION))
        : undefined,
      live: health?.mode === "live",
      activeDays: rows.filter((r) => r.plans + r.completed > 0).length,
      days: rows,
    }),
  );
} finally {
  await db.end();
}
