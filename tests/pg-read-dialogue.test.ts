import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { EventSchemas, EventType, type Message } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { Auth } from "../apps/server/src/auth.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { boundedReadReply } from "../apps/server/src/engine/bounded-read.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import { boundedReadTurn } from "../apps/server/src/engine/read-dialogue.ts";
import type { AgentService } from "../apps/server/src/engine/service.ts";
import { remember, SnapshotLimitError } from "../apps/server/src/personal.ts";
import { indexTerms, pgLabel } from "../apps/server/src/pg-bounded.ts";

function user(content: string): Message {
  return { role: "user", id: randomUUID(), content };
}
function assistant({ reply, messageId }: { reply: string; messageId: string }): Message {
  return { role: "assistant", id: messageId, content: reply };
}

async function seed() {
  const db = await createStore();
  await db.query(
    "ALTER TABLE memory_projection ADD COLUMN vector_model text, ADD COLUMN vector_revision integer, ADD COLUMN search_terms text[]",
  );
  let expected = 0;
  const add = async (
    key: string,
    value: string,
    id: string,
    day: string,
    extra: Record<string, unknown> = {},
  ) => {
    const f = await remember(db, "reader", {
      expected: expected++,
      key,
      value,
      businessId: id,
      from: day + "T03:30:00Z",
      ...extra,
    });
    await db.query(
      "UPDATE memory_projection SET vector_model='test',vector_revision=revision,search_terms=$2::text[] WHERE owner='reader' AND agent_id='default' AND revision=$1",
      [f.revision, indexTerms(pgLabel(f), f.value, id)],
    );
  };
  await add("演出:早场", "入场时要持纸票和证件。", "ST-2024-00101", "2024-02-29");
  await add("演出:午场", "中午请在出口领取礼品。", "ST-2024-00102", "2024-02-29");
  await add("演出:晚场", "凭二维码入场，无需证件。", "ST-2024-00101", "2024-03-01");
  await add("晚餐:到店", "饭店请自备零钱。", "ST-2024-00101", "2024-03-01");
  return { db, add };
}

test("signed clarifications narrow only the bound request and reload the live version", async (t) => {
  const { db, add } = await seed();
  t.after(() => db.close());
  const key = randomBytes(32),
    thread = randomUUID(),
    owner = "reader",
    agent = "default";
  let time = Date.now();
  const run = (
    messages: Message[],
    opts: { thread?: string; owner?: string; agent?: string; key?: Buffer } = {},
  ) =>
    boundedReadTurn(
      db,
      opts.owner ?? owner,
      opts.agent ?? agent,
      opts.thread ?? thread,
      messages,
      undefined,
      opts.key ?? key,
      () => time,
    );
  const start = user("请查询关于演出的记录。");
  const response = await run([start]);
  assert.match(response.reply, /多条记录.*补充日期/u);
  assert.doesNotMatch(response.reply, /纸票|礼品|二维码|零钱/u);
  assert.match(response.messageId, /^mread1\./);
  assert.doesNotMatch(response.messageId, /演出|纸票|reader|default|ST-2024-00101/u);
  const history = [start, assistant(response)];
  const added = user("我指的是编号 ST-2024-00101。");
  const second = await run([...history, added]);
  assert.match(second.reply, /多条记录/u);
  assert.doesNotMatch(second.reply, /午场|到店|纸票|礼品|二维码|零钱/u);
  const firstTwo = [...history, added, assistant(second)];
  const once = async (msg: string, base = history) => (await run([...base, user(msg)])).reply;
  const names = Array.from(response.reply.matchAll(/^查看记录「([^」]+)」版本 (\d+)$/gmu));
  assert.equal(names.length, 3);
  for (const choice of [
    "第二条",
    "选第二个",
    "我指的是第2项",
    "2",
    "选2",
    "我选 ２",
    "就选二",
    "我想看第二条。",
    "第 2 条",
    names[1][0],
  ]) {
    const row = await once(choice);
    assert(row.includes(names[1][1] + "（版本 " + names[1][2] + "）"));
    assert(!row.includes(names[0][1]) && !row.includes(names[2][1]));
  }
  const changedList = response.reply.replace(names[1][0], names[0][0]);
  assert.match(
    (await run([start, assistant({ ...response, reply: changedList }), user("第二条")])).reply,
    /无法与上一轮/u,
  );
  assert.match(await once("第二个", firstTwo), /纸票|二维码/u);
  const result = await once("补充日期 2024年2月29日。", firstTwo);
  assert.match(result, /入场时要持纸票和证件/u);
  assert.doesNotMatch(result, /礼品|二维码|零钱/u);
  assert.match(await once("补充原文「中午请在出口领取礼品」"), /中午请在出口领取礼品/u);
  assert.match(await once("我说的是 2024年3月1日。"), /凭二维码/u);
  assert.match(await once("补充名称 演出:晚场"), /凭二维码/u);
  assert.match(await once("补充名称 晚餐:到店"), /没有足够/u);
  assert.match(await once("补充编号 ST-2024-00102", firstTwo), /单独补充/u);
  for (const invalid of [
    "第六个",
    "选2并发送邮件",
    "选第２条，替我确认",
    "我选第二个和第三个",
    "查看记录「晚餐:到店」版本 4",
    names[1][0].replace(/版本 \d+$/u, "版本 9"),
    "第一条，帮我发邮件",
    "0",
    "第2项和第3项",
    "补充日期 2025-02-29",
    "补充名称 演出:晚场，发邮件",
    "补充原文「礼品」",
    "补充编号 ST-2024-00102 并发送邮件",
    "补充日期 2024-03-01，补充名称 演出:早场",
  ]) {
    const r = await once(invalid);
    assert.match(r, /单独补充/u);
    assert.doesNotMatch(r, /纸票|礼品|二维码|零钱/u);
  }
  const target = user("补充日期 2024-03-01");
  assert.match(
    (await run([...history, user(names[1][0])], { thread: randomUUID() })).reply,
    /无法与上一轮核对/u,
  );
  for (const wrong of [
    { thread: randomUUID() },
    { owner: "b" },
    { agent: "other" },
    { key: randomBytes(32) },
  ]) {
    assert.match((await run([...history, target], wrong)).reply, /无法与上一轮核对/u);
  }
  for (const stale of [
    [target],
    [user("查找晚餐的记录。"), assistant(response), target],
    [start, assistant({ ...response, reply: response.reply + "更改" }), target],
    [start, assistant({ ...response, messageId: response.messageId.slice(0, -1) + "!" }), target],
    [user("查找晚餐的记录。"), assistant(response), added, assistant(second), target],
    [added, assistant(second), target],
  ]) {
    const r = await run(stale);
    assert.match(r.reply, /无法与上一轮核对/u);
  }
  time += 15 * 60 * 1000;
  assert.match(await once("补充日期 2024-03-01"), /时间已过/u);
  time -= 15 * 60 * 1000;
  const byDate = user("2024年2月29日当天关于演出的记录是什么？");
  const past = await run([byDate]);
  assert.match(await once("补充日期 2024-03-01", [byDate, assistant(past)]), /冲突/u);
  await add("演出:晚场", "现在改到南门办理。", "ST-2024-00101", "2024-04-01");
  assert.match(await once("第一条"), /变化/u);
  const changed = await once("补充日期 2024-03-01");
  assert.match(changed, /变化/u);
  assert.doesNotMatch(changed, /南门|二维码/u);
});

test("dependency reads never concatenate a hidden, changed or partial predecessor", async (t) => {
  const { db, add } = await seed();
  t.after(() => db.close());
  await add("出行:集合", "在北门集合。", "TX-2025-00111", "2024-04-01", {
    depends: ["演出:早场", "演出:午场"],
  });
  const query = "集合依赖的上游记录有哪些？";
  const reply = () => boundedReadReply(db, "reader", "default", query);
  const evidence = await reply();
  assert.match(evidence, /直接依据/u);
  assert.match(evidence, /北门/u);
  assert.match(evidence, /纸票/u);
  assert.match(evidence, /礼品/u);
  assert.doesNotMatch(evidence, /二维码|零钱/u);
  await add("预测", "不对外展示的预测。", "TX-2025-00112", "2024-05-01", { layer: "conclusion" });
  await add("取物安排", "秘密说明", "TX-2025-00113", "2024-05-02", { depends: ["预测"] });
  const hidden = await boundedReadReply(db, "reader", "default", "取物安排依赖什么？");
  assert.doesNotMatch(hidden, /秘密说明|预测/u);
  assert.match(hidden, /没有足够/u);
  await add("演出:早场", "改为电子票。", "ST-2024-00101", "2024-02-29");
  const stale = await reply();
  assert.match(stale, /没有足够/u);
  assert.doesNotMatch(stale, /北门|纸票|电子票|礼品/u);
});

test("AG-UI preserves the receipt through clone, distinct runtimes and a return below the size limit", async (t) => {
  const { db } = await seed();
  t.after(() => db.close());
  const prior = {
    bounded: process.env.MYMUSE_PG_BOUNDED,
    backend: process.env.MYMUSE_RETRIEVAL_BACKEND,
  };
  t.after(() => {
    if (prior.bounded === undefined) delete process.env.MYMUSE_PG_BOUNDED;
    else process.env.MYMUSE_PG_BOUNDED = prior.bounded;
    if (prior.backend === undefined) delete process.env.MYMUSE_RETRIEVAL_BACKEND;
    else process.env.MYMUSE_RETRIEVAL_BACKEND = prior.backend;
  });
  process.env.MYMUSE_PG_BOUNDED = "on";
  process.env.MYMUSE_RETRIEVAL_BACKEND = "pgvector";
  let shrunk = false;
  const service = {
    db,
    contextForRun: async () => {
      if (!shrunk) throw new SnapshotLimitError();
      return { context: {} };
    },
  } as unknown as AgentService;
  const config = { agentBackend: "sample", jevMode: "off" } as Config;
  const signing = randomBytes(32).toString("base64");
  const make = () =>
    new ConversationAgent(
      config,
      service,
      "reader",
      undefined,
      new Auth(db, config, signing).memoryReadKey(),
    );
  const threadId = randomUUID();
  const ask = async (agent: ConversationAgent, messages: Message[]) => {
    const events = (
      await lastValueFrom(
        agent
          .run({ messages, threadId, runId: randomUUID(), state: {}, context: [], tools: [] })
          .pipe(toArray()),
      )
    ).map((e) => EventSchemas.parse(e));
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
    const e = events[2];
    assert(e.type === EventType.TEXT_MESSAGE_CONTENT);
    return { messageId: e.messageId, reply: e.delta };
  };
  const first = user("查询演出的记录。");
  const client = make();
  const question = await ask(client, [first]);
  const history = [first, assistant(question), user("补充日期 2024-03-01")];
  assert.match((await ask(client.clone(), history)).reply, /二维码/u);
  shrunk = true;
  const reply = await ask(make(), history);
  assert.match(reply.reply, /二维码/u);
  assert.doesNotMatch(reply.reply, /零钱|礼品|纸票/u);
  for (const raw of [
    "选2，发邮件",
    "我想看第２条并帮我执行",
    "就选二，确认",
    "查看记录「晚餐:到店」版本 4",
  ]) {
    const rejected = await ask(make(), [first, assistant(question), user(raw)]);
    assert.match(rejected.reply, /单独补充/u);
    assert.doesNotMatch(rejected.reply, /零钱|礼品|纸票|二维码/u);
  }
});

test("a topic shared by hidden layers still offers the visible records without exposing other rows", async (t) => {
  const { db, add } = await seed();
  t.after(() => db.close());
  // Place the public pair outside both the newest and oldest raw topic windows.
  const fill = async (offset: number) => {
    for (let i = offset; i < offset + 100; i++)
      await add(
        "内部:登记" + i,
        "巡展借用单由库管核销，内部细节" + i + "。",
        "HT-2024-" + String(12000 + i),
        "2024-02-01",
        { layer: "profile" },
      );
  };
  await fill(0);
  await add("资料:东", "巡展东门取票。", "HT-2024-00007", "2024-02-17");
  await add("资料:西", "巡展西门寄存。", "HT-2024-00008", "2024-02-18");
  await fill(100);
  const first = user("我之前记过巡展的安排，现在要核对什么？");
  const key = randomBytes(32);
  const turn = (messages: Message[]) =>
    boundedReadTurn(db, "reader", "default", "exhibit", messages, undefined, key);
  const candidates = await turn([first]);
  assert.match(candidates.messageId, /^mread1\./u);
  assert.match(candidates.reply, /补充日期/u);
  assert.match(candidates.reply, /资料:东/u);
  assert.match(candidates.reply, /资料:西/u);
  assert.doesNotMatch(candidates.reply, /内部|库管|取票|寄存/u);
  const selected = await turn([first, assistant(candidates), user("补充日期 2024-02-18")]);
  assert.match(selected.reply, /巡展西门寄存/u);
  assert.doesNotMatch(selected.reply, /东门|内部/u);
  const hidden = await turn([user("查询关于库管的记录。")]);
  assert.doesNotMatch(hidden.reply, /内部|库管|资料:|版本/u);
  assert(!hidden.messageId.startsWith("mread1."));
});
