// Synthetic, isolated PostgreSQL and loopback BGE only. Never use the daily database.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";

const databaseUrl = process.env.MYMUSE_TEST_PG ?? "";
const pg = new URL(databaseUrl);
const agentCoreUrl = process.env.MYMUSE_BENCH_URL;
assert(pg.hostname === "127.0.0.1" && pg.pathname === "/vector_bench" && pg.port !== "55487");
assert(agentCoreUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(agentCoreUrl));
const cases = JSON.parse(await readFile("benchmarks/memory-retrieval.json", "utf8")) as string[][];
const root = process.cwd();
const dataDir = await mkdtemp(join(tmpdir(), "muse-vector-"));
process.chdir(dataDir);
process.env.MYMUSE_VECTOR_RECALL = "true";
process.env.MYMUSE_VECTOR_INCREMENTAL = "true";
process.env.MYMUSE_VECTOR_TIMEOUT_MS = "600000";
const { createStore } = await import("../apps/server/src/db.ts");
const { createApp } = await import("../apps/server/src/app.ts");
const { remember } = await import("../apps/server/src/personal.ts");
const db = await createStore({ databaseUrl });
const { app, agent, auth } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 0,
  publicUrl: "http://127.0.0.1",
  allowedOrigins: [],
  googleRedirectUri: "http://127.0.0.1/api/google/callback",
  agentBackend: "sample",
  dataDir,
  computerEnabled: false,
  encryptionKey: randomBytes(32).toString("base64"),
  agentCoreUrl,
});
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
const owner = "local-user";
const { token } = await auth.session();
let pages = 0,
  encoded = 0,
  bytes = 0;
channel("mymuse.vector.pages").subscribe((m: unknown) => {
  const r = m as { pages: number; encoded: number; bytes: number };
  pages += r.pages;
  encoded += r.encoded;
  bytes += r.bytes;
});
const count = 100000;
const hard = process.argv.includes("--hard");
const longCount = 1024;
const tails = [
  ["应急搜救的卫星电话是多少", "蓝鲸救援的应急卫星电话号码为 QZ78195"],
  ["外地就诊结算要什么凭证", "跨省异地医保结算需出示电子凭证"],
  ["领养那只小狗的接送时间", "领养幼犬定于周五晚六点接送"],
  ["地下室漏水是谁修的", "地下室防水工程由王师傅维修"],
  ["看极光的出发地点", "追极光车队在西门广场出发"],
  ["钢琴调音找哪家", "钢琴调音请联系云杉琴行"],
  ["新生报到去哪里领钥匙", "新生入学报到后去宿管处领取钥匙"],
  ["保温杯坏了去哪里保修", "保温杯售后保修由北街专柜负责"],
];
assert.equal(cases.length, 24);
const key = (n: number) => "档案" + n;
try {
  const empty = await db.query("select 1 from personal_events limit 1");
  assert.equal(empty.rows.length, 0, "use a fresh dedicated benchmark database");
  await db.query(
    `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT 'local-user','default',i,k,tstzrange('2020-01-01',null,'[)'),timestamptz '2020-01-01'+i*interval '1 millisecond',
 jsonb_build_object('key',k,'revision',i,'status','active','layer','fact','depends','[]'::jsonb,'source','fixture','from','2020-01-01T00:00:00Z','value',
 CASE WHEN i<=24 THEN ($2::jsonb->>(i-1))
 WHEN i<=24+$3::int THEN left(repeat('资料归档，按批次核查表格、整理会议备忘和项目记录。',26),540)||coalesce($4::jsonb->>(i-25),'编号'||i)
 WHEN i<=48+$3::int AND $5::boolean THEN $6::jsonb->>(i-25-$3::int)
 ELSE '例会' END)
 FROM generate_series(1,$1::int) i CROSS JOIN LATERAL (SELECT '档案'||i AS k) names`,
    [
      count,
      JSON.stringify(cases.map((c) => c[1])),
      longCount,
      JSON.stringify(tails.slice(0, hard ? 8 : 1).map((t) => t[1])),
      hard,
      JSON.stringify(cases.map((c) => c[2])),
    ],
  );
  await db.query("analyze personal_events");
  console.log(JSON.stringify({ ready: true, count, longCount, hard }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/api/personal/suggest";
  async function run(name: string, n: number, concurrency: number, offset = 0) {
    pages = encoded = bytes = 0;
    const durations: number[] = [];
    let hit = 0,
      vector = 0;
    const start = performance.now();
    for (let i = 0; i < n; i += concurrency) {
      await Promise.all(
        Array.from({ length: Math.min(concurrency, n - i) }, async (_, j) => {
          const index = (offset + i + j) % cases.length;
          const tail = name.startsWith("tail");
          const target = hard ? index % tails.length : 0;
          const text =
            name === "update"
              ? "新增的个人预约事项"
              : name === "tail-long"
                ? "核查资料。".repeat(145) + tails[target][0]
                : tail
                  ? tails[target][0]
                  : cases[index][0];
          const before = performance.now();
          const result = await new Promise<{ vectorRecall: boolean; related: string[] }>(
            (resolve, reject) => {
              const req = request(
                url,
                {
                  method: "POST",
                  headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
                  signal: AbortSignal.timeout(650000),
                },
                (res) => {
                  let data = "";
                  res.setEncoding("utf8");
                  res.on("data", (part) => {
                    data += part;
                  });
                  res.on("error", reject);
                  res.on("end", () => {
                    try {
                      assert.equal(res.statusCode, 200);
                      resolve(JSON.parse(data));
                    } catch (e) {
                      reject(e);
                    }
                  });
                },
              );
              req.on("error", reject);
              req.end(JSON.stringify({ text }));
            },
          );
          durations.push(Math.round(performance.now() - before));
          if (result.vectorRecall) vector++;
          if (
            result.related.includes(key(name === "update" ? 100 : tail ? 25 + target : index + 1))
          )
            hit++;
          if (name === "warm" && !result.related.includes(key(index + 1)))
            console.log(JSON.stringify({ miss: index + 1, top: result.related }));
          if (name === "retract") assert(!result.related.includes(key(1)));
        }),
      );
    }
    durations.sort((a, b) => a - b);
    const quant = (p: number) => durations[Math.ceil(n * p) - 1];
    console.log(
      JSON.stringify({
        name,
        n,
        concurrency,
        hit,
        vector,
        p50: quant(0.5),
        p95: quant(0.95),
        max: quant(1),
        elapsed: Math.round(performance.now() - start),
        pages,
        encoded,
        bytes,
        nodePeakMB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    );
    assert.equal(vector, n);
    if (!["initial", "update", "retract"].includes(name)) {
      assert.equal(pages, 0);
      assert.equal(encoded, 0);
    }
    if (name.startsWith("tail") || name === "update") assert.equal(hit, n);
  }
  await run("initial", 1, 1);
  process.env.MYMUSE_VECTOR_TIMEOUT_MS = "3500";
  await run("tail", 1, 1);
  await run("tail-long", hard ? 32 : 8, 4);
  await run("warm", 24, 1);
  // Stay within the real API's 120 requests/minute, including long questions.
  await run("concurrent", hard ? 24 : 48, 4);
  await run("burst", 32, 8);
  await remember(db, owner, { key: key(100), expected: count, value: "新增的个人预约事项" });
  await run("update", 1, 1);
  assert(pages <= 2);
  assert(encoded <= 1);
  await remember(db, owner, {
    key: key(1),
    expected: count + 1,
    value: "移除",
    status: "retracted",
  });
  await run("retract", 1, 1);
  assert.equal(encoded, 0);
} finally {
  server.close();
  await agent.stop();
  await db.close();
  process.chdir(root);
  await rm(dataDir, { recursive: true, force: true });
}
