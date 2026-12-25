// Exercise the actual conversation path on an imported synthetic corpus.
// Do not send a partial result to any task, model, browser, or client tool.
import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventSchemas, EventType } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../../apps/server/src/app.ts";
import { createStore } from "../../apps/server/src/db.ts";
import { needsBoundedRead } from "../../apps/server/src/engine/bounded-read.ts";
import { ConversationAgent } from "../../apps/server/src/engine/conversation.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
const owner = "local-user",
  scope = "default";
const root = process.cwd();
const dataDir = await mkdtemp(join(tmpdir(), "muse-restricted-"));
process.chdir(dataDir);
try {
  const db = await createStore({ databaseUrl });
  try {
    const model = await preparePg(db, url);
    assert(await needsBoundedRead(db, owner, scope));
    assert.equal(await needsBoundedRead(db, owner, "other"), false);
    const config = {
      mode: "sample" as const,
      host: "127.0.0.1",
      port: 0,
      publicUrl: "http://127.0.0.1",
      allowedOrigins: [],
      googleRedirectUri: "http://127.0.0.1/api/google/callback",
      agentBackend: "sample" as const,
      dataDir,
      computerEnabled: false,
      encryptionKey: randomBytes(32).toString("base64"),
      agentCoreUrl: url,
    };
    const server = await createApp(db, config);
    try {
      const agent = new ConversationAgent(config, server.agent, owner);
      const timings: number[] = [];
      const counts = async () =>
        Promise.all(["actions", "tasks"].map(async (k) => (await db.list(owner, k)).length));
      const before = await counts();
      const ask = async (content: string) => {
        const start = performance.now();
        const events = (
          await lastValueFrom(
            agent
              .run({
                state: {},
                context: [],
                tools: [],
                messages: [{ role: "user", content, id: randomUUID() }],
                threadId: randomUUID(),
                runId: randomUUID(),
              })
              .pipe(toArray()),
          )
        ).map((e) => EventSchemas.parse(e));
        timings.push(performance.now() - start);
        assert.deepEqual(
          events.map((e) => e.type),
          [
            EventType.RUN_STARTED,
            EventType.TEXT_MESSAGE_START,
            EventType.TEXT_MESSAGE_CONTENT,
            EventType.TEXT_MESSAGE_END,
            EventType.RUN_FINISHED,
          ],
        );
        const response = events[2];
        assert(
          response.type === EventType.TEXT_MESSAGE_CONTENT &&
            response.delta.includes("未执行任何操作"),
        );
        return response.delta;
      };
      // Fetch a bounded ordered prefix of the business-ID index. Never
      // aggregate the million document bodies. Exclude the final identifier
      // because more rows for it may lie beyond the prefix. A goal sharing
      // an identifier with a fact is an ambiguity, not a unique fact.
      const fixtures = (
        await db.query<{
          code: string;
          keys: string[];
          values: string[];
          layers: string[];
        }>(
          `WITH sample AS MATERIALIZED (
          SELECT lower(data->>'businessId') AS code, fact_key, revision,
            data->>'value' AS value, data->>'layer' AS layer
          FROM personal_events WHERE owner=$1 AND agent_id=$2 AND data ? 'businessId'
          ORDER BY lower(data->>'businessId'),revision LIMIT 2048
        ), active AS MATERIALIZED (
          SELECT s.* FROM sample s JOIN LATERAL (
            SELECT 1 FROM memory_projection p WHERE p.owner=$1 AND p.agent_id=$2
              AND p.fact_key=s.fact_key AND p.revision=s.revision AND p.usable AND NOT p.stale
              AND p.status='active' AND p.valid_from <= statement_timestamp()
              AND (p.valid_until IS NULL OR p.valid_until > statement_timestamp())
            LIMIT 1
          ) v ON true WHERE s.code < (SELECT max(code) FROM sample)
        ), groups AS (
          SELECT code,array_agg(fact_key ORDER BY revision) AS keys,
            array_agg(value ORDER BY revision) AS values,
            array_agg(layer ORDER BY revision) AS layers,
            count(*) AS total, count(*) FILTER(WHERE layer='fact') AS facts
          FROM active GROUP BY code
        ), ranked AS (
          SELECT *,row_number() OVER (PARTITION BY total,facts ORDER BY code) AS position
            FROM groups WHERE facts>0 AND total<=2
        ) SELECT code,keys,values,layers FROM ranked WHERE position<=5 ORDER BY code`,
          [owner, scope],
        )
      ).rows;
      const named = fixtures.filter((v) => v.keys.length === 1);
      const duplicates = fixtures.filter(
        (v) => v.keys.length === 2 && v.layers.every((layer) => layer === "fact"),
      );
      const mixed = fixtures.filter((v) => v.layers.some((layer) => layer !== "fact"));
      assert.equal(named.length, 5);
      assert.equal(duplicates.length, 5);
      for (const entry of mixed) {
        const response = await ask("查询编号 " + entry.code + " 对应的记录。");
        assert(response.includes("多条记录"), "Unconfirmed mixed-layer choice");
        assert(entry.values.every((v) => !response.includes(v)));
        assert(entry.keys.every((key, i) => entry.layers[i] === "fact" || !response.includes(key)));
        const choice = response.split("\n").find((v) => v.startsWith("查看记录「"));
        assert(choice);
        assert((await ask(choice)).includes(entry.values[entry.layers.indexOf("fact")]));
      }
      for (const entry of named) {
        const response = await ask("查询编号 " + entry.code + " 对应的记录，之后帮我发邮件。");
        assert(
          response.includes(entry.keys[0]) && response.includes(entry.values[0]),
          "Expected unique fact " +
            entry.code +
            " got " +
            (response.includes("多条记录")
              ? "ambiguous"
              : response.includes("不完整")
                ? "incomplete"
                : "no-match"),
        );
      }
      let selectedCount = 0,
        blockedContinuation = 0;
      for (const entry of duplicates) {
        const response = await ask("查询编号 " + entry.code + " 对应的记录。");
        assert(response.includes("多条记录") && entry.keys.every((k) => response.includes(k)));
        assert(
          entry.values.every((v) => !response.includes(v)),
          "Chose an ambiguous value",
        );
        const options = response.split("\n").filter((v) => v.startsWith("查看记录「"));
        assert.equal(options.length, entry.keys.length);
        for (const [i, key] of entry.keys.entries()) {
          const option = options.find((v) => v.startsWith("查看记录「" + key + "」"));
          assert(option);
          const selected = await ask(option);
          assert(selected.includes(entry.values[i]));
          assert(entry.values.every((value, j) => j === i || !selected.includes(value)));
          selectedCount++;
        }
        const malformed = await ask(options[0] + "，并发邮件");
        assert(
          malformed.includes("只复制一行") && entry.values.every((v) => !malformed.includes(v)),
        );
        blockedContinuation++;
      }
      assert((await ask("这个月还有多少报销额度？")).includes("不足以计算"));
      assert((await ask("查询编号 ZZ-9999-99999 的记录。")).includes("没有足够"));
      const after = await counts();
      assert.deepEqual(after, before);
      console.log(
        JSON.stringify({
          size: new URL(databaseUrl).pathname,
          model,
          matched: named.length,
          clarified: duplicates.length,
          selectedCount,
          blockedContinuation,
          mixedLayers: mixed.length,
          blockedAggregates: 1,
          missing: 1,
          actionsCreated: after[0] - before[0],
          tasksCreated: after[1] - before[1],
          toolCalls: 0,
          requests: timings.length,
          maxMs: Math.max(...timings),
          rssMiB: process.memoryUsage.rss() / 2 ** 20,
        }),
      );
    } finally {
      await server.agent.stop();
    }
  } finally {
    await db.close();
  }
} finally {
  process.chdir(root);
  await rm(dataDir, { recursive: true, force: true });
}
