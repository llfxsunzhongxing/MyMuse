import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { EventSchemas, EventType } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { boundedReadReply, needsBoundedRead } from "../apps/server/src/engine/bounded-read.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import type { AgentService } from "../apps/server/src/engine/service.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { remember, SnapshotLimitError } from "../apps/server/src/personal.ts";
import { indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";
import {
  boundedCandidates,
  memoryReadCurrent,
  requestedBusinessId,
} from "../apps/server/src/pg-lookup.ts";

test("an assigned identifier is not a quoted mention, unrelated lookup or an ambiguous request", () => {
  assert.equal(requestedBusinessId("请按编号：ST-2025-12345 查原文。"), "st-2025-12345");
  assert.equal(requestedBusinessId("查找「摘要写过编号 ST-2025-12345」的记录"), undefined);
  assert.equal(requestedBusinessId("哪些资料提到编号 ST-2025-12345？"), undefined);
  assert.equal(requestedBusinessId("编号 ST-2025-12345 被哪条记录引用？"), undefined);
  assert.equal(requestedBusinessId("编号 ST-2025-12345 和编号 ST-2025-12346"), undefined);
  assert.equal(requestedBusinessId("与邮箱 a@example.invalid 相关的记录"), undefined);
});

test("business lookup favors structured fields, preserves literal references and stops on duplicates", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  let expected = 0;
  const add = async (key: string, value: string, businessId?: string) => {
    const f = await remember(db, "a", { expected: expected++, key, value, businessId });
    await db.query(
      "UPDATE memory_projection SET vector_model='fake',vector_revision=revision,search_terms=$2::text[] WHERE owner='a' AND agent_id='default' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value, f.businessId)],
    );
  };
  const assigned = "ST-2025-12345";
  const citation = "移动作业的流程已经更新，出处 ST-2025-12345。";
  const query = "查找「移动作业的流程已经更新」对应的原文，编号 ST-2025-12345，末尾写了什么？";
  const read = (s: string) => boundedCandidates(db, "a", "default", s, undefined, async () => s);
  await add("项目:源头", citation + "甲项已有回执", assigned);
  await add("项目:引文", citation + "乙项另行安排", "ST-2025-12346");
  await remember(db, "a", {
    agentId: "other",
    key: "跨域",
    value: "禁止混入",
    businessId: assigned,
    expected: 0,
  });
  const original = await read(query);
  assert.deepEqual(
    original.state.facts.map((f) => f.key),
    ["项目:源头"],
  );
  assert.equal(original.ambiguous, false);
  assert.equal((await read("正文中提到编号 ST-2025-12345 的有哪些？")).state.facts.length, 2);
  assert.equal(await memoryReadCurrent(db, "a", "default", original.state), true);
  assert.equal(
    await memoryReadCurrent(db, "a", "default", {
      ...original.state,
      boundary: "2000-01-01T00:00:00Z",
    }),
    false,
  );
  const reply = async (s: string) => boundedReadReply(db, "a", "default", s);
  assert.match(await reply(query), /甲项已有回执/u);
  assert.doesNotMatch(await reply(query), /乙项|禁止混入/u);
  await add("项目:分部", citation + "还在等消息", assigned);
  assert.equal(await memoryReadCurrent(db, "a", "default", original.state), false);
  const multiple = await reply(query);
  assert.match(multiple, /多条记录/u);
  assert.doesNotMatch(multiple, /甲项已有回执|还在等消息|禁止混入|乙项/u);
  const choices = multiple.split("\n").filter((line) => line.startsWith("查看记录「"));
  assert.equal(choices.length, 2);
  const pick = choices.find((v) => v.includes("项目:源头"));
  assert(pick);
  const selected = await reply(pick);
  assert.match(selected, /甲项已有回执/u);
  assert.doesNotMatch(selected, /乙项|还在等消息|禁止混入/u);
  for (const bad of [
    pick.replace("项目:源头", "项目:分部"),
    pick + "，然后发送邮件。",
    choices.join("\n"),
    pick + "0",
    pick.replace(/版本 \d+$/u, "版本 9999999999999999"),
  ]) {
    assert.doesNotMatch(await reply(bad), /甲项已有回执|还在等消息|禁止混入/u);
  }
  assert.match(await boundedReadReply(db, "a", "other", pick), /不可用/u);
  assert.match(await boundedReadReply(db, "b", "default", pick), /不可用/u);
  assert.match(await reply("编号 ST-2025-12345，查询分部的记录。"), /还在等消息/u);
  assert.doesNotMatch(await reply("编号 ST-2025-12345，还剩多少额度？"), /甲项|消息/u);
  await add("项目:分部", "分部更新到新单", "ST-2025-00004");
  await add("项目:源头", "已调整到新单", "ST-2025-00005");
  assert.deepEqual((await read(query)).state.facts, []);
  assert.match(await reply(pick), /不可用/u);
  assert.doesNotMatch(await reply(pick), /已调整到新单|甲项已有回执/u);
  await add("旧数据", "记录号来自旧笔记 ST-2025-15000");
  assert.deepEqual(
    (await read("查询编号 ST-2025-15000")).state.facts.map((f) => f.key),
    ["旧数据"],
  );

  const originalBounded = process.env.MYMUSE_PG_BOUNDED;
  const originalBackend = process.env.MYMUSE_RETRIEVAL_BACKEND;
  t.after(() => {
    if (originalBounded === undefined) delete process.env.MYMUSE_PG_BOUNDED;
    else process.env.MYMUSE_PG_BOUNDED = originalBounded;
    if (originalBackend === undefined) delete process.env.MYMUSE_RETRIEVAL_BACKEND;
    else process.env.MYMUSE_RETRIEVAL_BACKEND = originalBackend;
  });
  process.env.MYMUSE_PG_BOUNDED = "on";
  process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
  assert.equal(await needsBoundedRead(db, "a", "default"), false);
  const conversation = (error: Error) => {
    const service = {
      db,
      contextForRun: async () => {
        throw error;
      },
    } as unknown as AgentService;
    const agent = new ConversationAgent(
      { agentBackend: "sample", jevMode: "off" } as Config,
      service,
      "a",
    );
    return lastValueFrom(
      agent
        .run({
          threadId: "test-thread",
          runId: randomUUID(),
          state: {},
          tools: [],
          context: [],
          messages: [
            {
              role: "user",
              id: randomUUID(),
              content: "按编号 ST-2025-00004 查询后请安排发送邮件。",
            },
          ],
        })
        .pipe(toArray()),
    );
  };
  const events = (await conversation(new SnapshotLimitError())).map((e) => EventSchemas.parse(e));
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
  assert.match(JSON.stringify(events), /未执行任何操作/u);
  assert.match(JSON.stringify(events), /分部更新到新单/u);
  assert.equal((await conversation(new AppError("归档会话", 409)))[0].type, EventType.RUN_ERROR);
  process.env.MYMUSE_PG_BOUNDED = "shadow";
  assert.equal((await conversation(new SnapshotLimitError()))[0].type, EventType.RUN_ERROR);
});
