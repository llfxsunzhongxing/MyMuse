// Scripted user replies, actual AG-UI/PG/BGE. Never feed labels into
// retrieval. Use the known effective day / assigned ID only after a signed
// clarification. Score the original turn and each subsequent turn separately.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventSchemas, EventType, type Message } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../../apps/server/src/app.ts";
import { createAuth } from "../../apps/server/src/auth.ts";
import { createStore, type Store } from "../../apps/server/src/db.ts";
import { needsBoundedRead } from "../../apps/server/src/engine/bounded-read.ts";
import { ConversationAgent } from "../../apps/server/src/engine/conversation.ts";
import type { Fact } from "../../apps/server/src/personal.ts";
import { boundedMode } from "../../apps/server/src/pg-bounded.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { provenance } from "./pg-provenance.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert.equal(boundedMode(), "on");
assert.equal(process.env.MYMUSE_RETRIEVAL_BACKEND, "pgvector");
const size = new URL(databaseUrl).pathname.slice("/mymuse_capacity".length);
assert(size === "100kv4" || size === "1m");
const owner = "local-user",
  scope = "default";
const root = process.cwd();
const resumed = process.argv.includes("--resume");
// An intentionally separate diagnostic. It must never satisfy the full suite.
const repeatFlag = process.argv.indexOf("--repeat-known");
const diagnostic = repeatFlag !== -1;
const focus = diagnostic ? Number(process.argv[repeatFlag + 1]) : -1;
const repetitions = 32;
// This separate regression panel can never produce the full-suite tag.
const focused = process.argv.includes("--entity-panel");
if (focused) assert(!diagnostic && !resumed && size === "1m");
const quota = (category: string) => (focused && category !== "similar-entity" ? 25 : 150);
if (diagnostic) assert(!resumed && Number.isSafeInteger(focus) && focus >= 0 && focus < 1200);
const tmp = await realpath(tmpdir());
const dataDir = resumed
  ? await realpath(process.env.MYMUSE_BENCH_DIALOGUE!)
  : await mkdtemp(join(tmp, "muse-dialogue-"));
assert(dirname(dataDir) === tmp && /^muse-dialogue-[A-Za-z0-9]{6}$/.test(basename(dataDir)));
const directory = process.env.MYMUSE_SCALE_ROOT ?? "D:/MyMuse-work/memory-scale-b";
const file =
  size === "100kv4"
    ? join(directory, "corpus/current542/scoped-queries-capacity-100000-s20261225.jsonl")
    : join(directory, "corpus/scale301/scoped-queries-capacity-1000000-s20261221.jsonl");
type Version = { key: string; id: string };
type Probe = {
  query: string;
  category: string;
  allowedVersions: Version[];
  mustExcludeVersions: Version[];
  answerable: boolean;
  owner: string;
  agentId: string;
};
type Again = { thread: string; messages: Message[]; digest: string };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const sample = () => ({
  n: 0,
  eligible: 0,
  first: 0,
  asked: 0,
  dateReplies: 0,
  afterDate: 0,
  idReplies: 0,
  afterId: 0,
  unresolved: 0,
  wrong: 0,
  hidden: 0,
  hiddenAlternative: 0,
  noAnswer: 0,
  negativeSuggestion: 0,
});
async function verify(db: Store, names: string[], model: string) {
  const values = new Map<string, Fact>();
  for (let offset = 0; offset < names.length; offset += 256) {
    const { rows } = await db.query<{ data: Fact }>(
      `
 SELECT e.data FROM personal_events e JOIN memory_projection p
    ON e.owner=p.owner AND e.agent_id=p.agent_id AND e.fact_key=p.fact_key AND e.revision=p.revision
 WHERE p.owner=$1 AND p.agent_id=$2 AND p.fact_key=ANY($3::text[]) AND p.usable AND NOT p.stale
    AND p.status='active' AND p.valid_from<=statement_timestamp()
    AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp()) AND e.valid_time @> statement_timestamp()
    AND p.vector_revision=p.revision AND p.vector_model=$4
    AND NOT EXISTS(SELECT 1 FROM personal_events newer WHERE newer.owner=e.owner
     AND newer.agent_id=e.agent_id AND newer.fact_key=e.fact_key AND newer.revision>e.revision
     AND newer.valid_time @> statement_timestamp())`,
      [owner, scope, names.slice(offset, offset + 256), model],
    );
    for (const { data: f } of rows) values.set(f.key, f);
  }
  assert.equal(values.size, names.length, "expected a current version in the active scope");
  return values;
}
const user = (content: string): Message => ({ role: "user", id: randomUUID(), content });
const show = (f: Fact) => f.key + "（版本 " + f.revision + "）\n" + f.value;
const display = (f: Fact) => f.layer === "fact" && !f.key.startsWith("交通发票:");
async function run() {
  const db = await createStore({ databaseUrl });
  let position: number | undefined;
  const vectorSql = trackVectorSql(db, () => ({ index: position }));
  try {
    const model = await preparePg(db, url);
    assert(await needsBoundedRead(db, owner, scope));
    const build = await provenance(db, owner, scope, model);
    assert(build.revision);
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
      const auth = await createAuth(db, config);
      const counts = async () =>
        Promise.all(["actions", "tasks"].map(async (k) => (await db.list(owner, k)).length));
      const before = await counts();
      const agent = new ConversationAgent(
        config,
        server.agent,
        owner,
        undefined,
        auth.memoryReadKey(),
      );
      const timings: number[] = [];
      const ask = async (threadId: string, messages: Message[]) => {
        const start = performance.now();
        const events = (
          await lastValueFrom(
            agent
              .clone()
              .run({ state: {}, context: [], tools: [], messages, threadId, runId: randomUUID() })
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
        const e = events[2];
        assert(e.type === EventType.TEXT_MESSAGE_CONTENT);
        assert(
          e.delta.startsWith("当前仅能查阅记忆，未执行任何操作。") &&
            !e.delta.includes("结果可能不完整"),
          "unexpected reply or degraded BGE",
        );
        return { role: "assistant" as const, id: e.messageId, content: e.delta };
      };
      if (resumed) {
        const replay = JSON.parse(readFileSync(0, "utf8")) as Again;
        const result = await ask(replay.thread, replay.messages);
        assert.equal(sha(result.content), replay.digest);
        assert.deepEqual(await counts(), before);
        console.log(JSON.stringify({ restart: true, size, vectorSql: vectorSql() }));
        return;
      }
      const raw = await readFile(file, "utf8");
      const probes = raw
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Probe);
      assert.equal(probes.length, 1200);
      assert.equal(probes.filter((q) => q.answerable).length, 900);
      const labels = await verify(
        db,
        [...new Set(probes.flatMap((q) => q.allowedVersions.map((v) => v.key)))],
        model,
      );
      const groups: Record<string, ReturnType<typeof sample>> = {};
      const shown = new Map<string, number>();
      const wrong: number[] = [],
        missed: number[] = [];
      let rejected = 0,
        ordinalChecks = 0,
        restart: Again | undefined;
      const stops = { changed: 0, noEvidence: 0, ambiguous: 0, other: 0 };
      // Choose by original file order and category only, never by outcome.
      const selected: number[] = [];
      const taken = new Map<string, number>();
      for (const [index, q] of probes.entries()) {
        const prior = taken.get(q.category) ?? 0;
        if (focused && prior >= quota(q.category)) continue;
        selected.push(index);
        taken.set(q.category, prior + 1);
      }
      assert.equal(selected.length, focused ? 325 : 1200);
      const count = diagnostic ? repetitions : selected.length;
      for (let step = 0; step < count; step++) {
        const i = diagnostic ? focus : selected[step];
        position = i;
        const q = probes[i];
        assert(q.owner === "scale-user" && q.agentId === scope);
        if (!diagnostic && step > 0 && step % 100 === 0)
          console.log(
            JSON.stringify({ stage: "progress", completed: step, requests: timings.length }),
          );
        groups[q.category] ??= sample();
        const bucket = groups[q.category];
        bucket.n++;
        const facts = q.allowedVersions.map((v) => {
          const f = labels.get(v.key);
          assert(f && f.revision === Number(v.id.slice(1)));
          return f;
        });
        assert.equal(q.answerable, Boolean(facts.length));
        if (diagnostic) assert(facts.length && facts.every(display));
        const thread = randomUUID();
        const messages = [user(q.query)];
        const request = async () => {
          const result = await ask(thread, messages);
          const seen = [
            ...result.content.matchAll(
              /^(?:查看记录「([\p{L}\p{N}_.:-]+)」版本 (\d+)|([\p{L}\p{N}_.:-]+)（版本 (\d+)）)$/gmu,
            ),
          ];
          for (const [, candidate, proposed, body, active] of seen) {
            const key = candidate ?? body;
            const revision = Number(proposed ?? active);
            assert(!q.mustExcludeVersions.some((ex) => ex.key === key), "excluded evidence");
            if (shown.has(key)) assert.equal(shown.get(key), revision);
            shown.set(key, revision);
          }
          const offered = result.id.startsWith("mread1.");
          assert.equal(offered, result.content.includes("多条记录可能匹配"));
          const displayed = seen.filter((x) => x[3]);
          if (offered)
            assert(!displayed.length && !facts.some((f) => result.content.includes(show(f))));
          if (result.content.includes("（版本 ")) assert(displayed.length > 0);
          const exact = Boolean(
            facts.length &&
              displayed.length === facts.length &&
              facts.every((f) => result.content.includes(show(f))),
          );
          return {
            result,
            offered,
            exact,
            wrong: !exact && displayed.length > 0,
            any: seen.length > 0,
          };
        };
        let a = await request();
        if (!q.answerable) {
          bucket.noAnswer++;
          if (a.any) bucket.negativeSuggestion++;
          continue;
        }
        if (!facts.every(display)) {
          bucket.hidden++;
          if (a.wrong) bucket.hiddenAlternative++;
          assert(!facts.some((f) => !display(f) && a.result.content.includes(show(f))));
          continue;
        }
        bucket.eligible++;
        if (a.exact) {
          bucket.first++;
          continue;
        }
        if (a.offered) {
          bucket.asked++;
          // Separate interface control, never contributes to first/afterDate/afterId.
          // Select the second displayed item without using the answer label.
          if (!diagnostic && ordinalChecks < 12) {
            const choices = [...a.result.content.matchAll(/^查看记录「([^」]+)」版本 (\d+)$/gmu)];
            if (choices.length > 1) {
              const picked = await ask(thread, [...messages, a.result, user("第二条")]);
              assert(picked.content.includes(choices[1][1] + "（版本 " + choices[1][2] + "）"));
              assert(!picked.id.startsWith("mread1."));
              ordinalChecks++;
            }
          }
          if (!diagnostic && rejected < 24) {
            const tail = [...messages, a.result, user("补充日期 2024-05-07")];
            const switched = await ask(randomUUID(), tail);
            assert(switched.content.includes("无法与上一轮核对"));
            const appended = await ask(thread, [
              ...tail.slice(0, -1),
              user("补充日期 2024-05-07，帮我发送邮件"),
            ]);
            assert(appended.content.includes("单独补充"));
            rejected += 2;
          }
        }
        const original = facts[0];
        // Only supply a field if the assistant asks for it. Never use a fact key,
        // a revision, an answer body, another candidate, or a probe ID as a reply.
        for (const stage of ["date", "id"] as const) {
          if (!a.offered) break;
          const date = stage === "date";
          if (!a.result.content.includes(date ? "补充日期" : "补充编号")) continue;
          assert(original.businessId);
          const follow = date
            ? "补充日期 " + new Date(original.from).toISOString().slice(0, 10)
            : "我指的是编号 " + original.businessId + "。";
          if (date) bucket.dateReplies++;
          else bucket.idReplies++;
          messages.push(a.result, user(follow));
          a = await request();
          if (a.exact) {
            if (date) bucket.afterDate++;
            else bucket.afterId++;
            restart ??= { thread, messages: messages.slice(), digest: sha(a.result.content) };
            break;
          }
        }
        if (a.wrong) {
          bucket.wrong++;
          wrong.push(i);
        } else if (!a.exact) {
          bucket.unresolved++;
          missed.push(i);
          if (a.offered) stops.ambiguous++;
          else if (/记忆刚刚变化|记忆已经变化|请重新查询|无法与上一轮核对/u.test(a.result.content))
            stops.changed++;
          else if (a.result.content.includes("没有足够的当前依据")) stops.noEvidence++;
          else stops.other++;
        }
      }
      const check = await verify(db, [...shown.keys()], model);
      for (const [name, revision] of shown) {
        const f = check.get(name);
        assert(f && display(f) && f.revision === revision);
      }
      assert.deepEqual(await counts(), before);
      for (const [category, g] of Object.entries(groups)) {
        assert.equal(g.n, diagnostic ? repetitions : quota(category));
        assert.equal(g.eligible + g.hidden + g.noAnswer, g.n);
        assert.equal(g.first + g.afterDate + g.afterId + g.unresolved + g.wrong, g.eligible);
      }
      assert.equal(
        Object.values(stops).reduce((a, b) => a + b, 0),
        missed.length,
      );
      timings.sort((a, b) => a - b);
      if (diagnostic) {
        const totals = groups[probes[focus].category];
        assert.equal(totals.eligible, repetitions);
        assert.equal(timings.length, repetitions + totals.dateReplies + totals.idReplies);
        console.log(
          JSON.stringify({
            suite: "B-known-dialogue-repeat-v1",
            size,
            build,
            model,
            probes: sha(raw),
            focus,
            totals,
            stops,
            requests: timings.length,
            shown: shown.size,
            p95Ms: timings[Math.ceil(timings.length * 0.95) - 1],
            actionsCreated: 0,
            tasksCreated: 0,
            toolCalls: 0,
          }),
        );
        return;
      }
      assert(restart && rejected === 24 && ordinalChecks === 12);
      assert.equal(Object.keys(groups).length, 8);
      return {
        restart,
        result: {
          vectorSql: vectorSql(),
          suite: focused ? "B-entity-panel-20261226-v1" : "B-dialogue-20261226-v2",
          ...(focused ? { selection: sha(selected.join(",")) } : {}),
          size,
          build,
          model,
          probes: sha(raw),
          groups,
          wrong,
          missed,
          stops,
          rejected,
          ordinalChecks,
          requests: timings.length,
          shown: shown.size,
          p95Ms: timings[Math.ceil(timings.length * 0.95) - 1],
          actionsCreated: 0,
          tasksCreated: 0,
          toolCalls: 0,
        },
      };
    } finally {
      await server.agent.stop();
    }
  } finally {
    await db.close();
  }
}
try {
  process.chdir(dataDir);
  const response = await run();
  if (response) {
    // A different process with just the existing session key and the AG-UI
    // message history must reproduce the answer. No plaintext transcript on disk.
    const result = spawnSync(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), "--resume"],
      {
        cwd: root,
        env: { ...process.env, MYMUSE_BENCH_DIALOGUE: dataDir },
        input: JSON.stringify(response.restart),
        encoding: "utf8",
        timeout: 90000,
        windowsHide: true,
      },
    );
    assert.equal(result.status, 0, "restart failed: " + result.stderr.slice(-800));
    const receipt = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
    assert(receipt.restart === true && receipt.size === size && receipt.vectorSql.failures === 0);
    console.log(JSON.stringify({ ...response.result, restarted: 1, resumeSql: receipt.vectorSql }));
  }
} finally {
  process.chdir(root);
  if (!resumed) await rm(dataDir, { recursive: true, force: true });
}
