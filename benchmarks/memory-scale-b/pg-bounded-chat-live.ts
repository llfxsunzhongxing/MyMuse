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
      // This non-trivial case must use two different active keys with a
      // shared identifier, not two historical revisions of the same fact.
      const pairs = async (n: number) =>
        (
          await db.query<{ code: string; keys: string[]; values: string[] }>(
            `SELECT lower(e.data->>'businessId') AS code, array_agg(p.fact_key) AS keys,
          array_agg(e.data->>'value') AS values
          FROM personal_events e JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
          WHERE e.owner=$1 AND e.agent_id=$2 AND e.data ? 'businessId'
            AND e.data->>'layer'='fact' AND p.usable AND NOT p.stale
          GROUP BY lower(e.data->>'businessId') HAVING count(*)=$3
          ORDER BY 1 LIMIT 5`,
            [owner, scope, n],
          )
        ).rows;
      const named = await pairs(1),
        duplicates = await pairs(2);
      assert.equal(named.length, 5);
      assert.equal(duplicates.length, 5);
      for (const entry of named) {
        const response = await ask("查询编号 " + entry.code + " 对应的记录，之后帮我发邮件。");
        assert(response.includes(entry.keys[0]) && response.includes(entry.values[0]));
      }
      for (const entry of duplicates) {
        const response = await ask("查询编号 " + entry.code + " 对应的记录。");
        assert(response.includes("多条记录") && entry.keys.every((k) => response.includes(k)));
        assert(
          entry.values.every((v) => !response.includes(v)),
          "Chose an ambiguous value",
        );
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
