import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import { personalProjection, remember, reviewMemory } from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";
import { type ActionProposal, emailDraftSchema } from "../packages/domain/src/index.ts";

const live = process.argv.includes("--live");
if (live && !process.env.DEEPSEEK_API_KEY)
  throw Error("Set DEEPSEEK_API_KEY for synthetic live tasks");
process.env.MYMUSE_EMBEDDED_DB = "true";
process.env.DO_NOT_TRACK = "1";
process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";
const owner = "recall-fixture";
const old = "north-archive@example.com",
  current = "lunar-mail@example.com",
  key = "采购邮箱";
const probes = [
  [key, old, "青瓷采购项目的收件人用哪个邮箱？", "青瓷采购项目的收件人和邮箱需要核对"],
  ["保修卡", "镜头序号 ZX-4279", "帮我查找镜头编号ZX4279的维修资料", "帮我查找镜头编号的维修资料"],
  ["交通", "海棠路口乘公交去园区", "海棠站上班搭巴士怎么走", "上班怎么走去园区"],
  ["复查", "季度复诊", "榆林医院的预约信息要确认", "医院的预约信息要确认", "到榆林医院取片"],
  ["付款", "尾款审批", "金桂合作社的发票何时提交", "合作社的发票何时提交", "到金桂合作社核验收据"],
  ["选课", "课程安排", "松涛书院的培训安排有变", "书院的培训安排有变", "向松涛书院报名"],
  ["寄件", "物流登记", "白鹭港的包裹需要改期", "港口的包裹需要改期", "转交白鹭港仓库"],
  ["餐食", "不吃香菜", "订餐请避开芫荽", "订餐请避开其他食材"],
  ["仪器", "实验台显微镜编号 MK-8825", "MK8825还有哪些借出记录", "还有哪些仪器借出记录"],
  ["饮品", "燕麦拿铁不要糖", "燕麦咖啡怎么点单", "咖啡怎么点单"],
  ["约定", "上门服务", "梧桐公馆的清洁预约改期", "公馆的清洁预约改期", "前往梧桐公馆"],
  ["资质", "资格复审", "碧波潜水证的复审日期", "潜水证的复审日期", "续办碧波潜水证"],
] as const;
const db = await createStore();
const dir = await mkdtemp(join(tmpdir(), "mymuse-recall-"));
let stop: (() => Promise<void>) | undefined;
try {
  const seed = probes.map(([k, value, , , nextStep]) => ({
    key: k,
    value,
    nextStep,
    layer: "fact",
  }));
  const noise = (i: number) => ({
    key: "跟进" + i,
    value: probes[i % probes.length][3] + "，第" + i + "期往来记录",
    layer: i % 3 ? "conclusion" : "fact",
  });
  const insert = async (start: number, count: number, age: number) => {
    const now = Date.now();
    const rows = Array.from({ length: count }, (_, i) => ({
      ...((start === 0 && seed[i]) || noise(start + i)),
      revision: start + i + 1,
      source: "synthetic",
      depends: [],
      status: "active",
      from: new Date(now - age * 86400000 + (age ? i * 1000 : i - count)).toISOString(),
    }));
    await db.query(
      `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT $1,'default',(r->>'revision')::int,r->>'key',tstzrange((r->>'from')::timestamptz,null,'[)'),(r->>'from')::timestamptz,r||jsonb_build_object('known',r->>'from') FROM jsonb_array_elements($2::jsonb) r`,
      [owner, JSON.stringify(rows)],
    );
  };
  await insert(0, seed.length, 90);
  await insert(seed.length, 5000 - seed.length, 30);
  await remember(db, owner, { key, expected: 0, agentId: "other", value: "private@example.com" });
  await remember(db, "other", { key, expected: 0, value: "private@example.com" });
  const context = async (query: string) => {
    const { entries, isRetired } = await personalProjection(db, owner, "default");
    const ctx = await assembleRunContext({
      traceId: "scale",
      memories: entries,
      isRetired,
      query,
      handoff: {
        lastProcessed: "",
        filesChanged: [],
        unfinished: [],
        openConclusions: [],
        updatedAt: new Date().toISOString(),
      },
    });
    if (JSON.stringify(ctx).includes("private@example.com")) throw Error("Scope leak");
    return ctx.currentTask;
  };
  const ranks = [];
  for (const [k, , q] of probes) {
    const started = performance.now();
    const hint = await suggest(db, owner, { text: q });
    const items = await context(q);
    ranks.push({
      key: k,
      suggest: hint.related.indexOf(k) + 1,
      context: items.findIndex((x) => x.text.startsWith(k + " = ")) + 1,
      ms: Math.round(performance.now() - started),
    });
  }
  const transfer = [];
  for (const [target, question] of [
    ["仪器", "记录里的 MK_8825 是什么设备？"],
    ["付款", "去金桂那边还要办什么手续？"],
    ["资质", "最近提过碧波的什么证书？"],
    ["餐食", "我对香菜有什么要求？"],
    ["复查", "上次提到榆林是打算去做什么？"],
    ["寄件", "查一下白鹭那边仓库的安排"],
    ["约定", "要去梧桐那边做什么？"],
    ["保修卡", "全角编号ＺＸ４２７９对应哪件物品？"],
  ]) {
    const hint = await suggest(db, owner, { text: question });
    const items = await context(question);
    transfer.push({
      target,
      suggest: hint.related.indexOf(target) + 1,
      context: items.findIndex((x) => x.text.startsWith(target + " = ")) + 1,
    });
  }
  const judgments: {
    target: string;
    position: number;
    expected: boolean;
    conflicts: string[];
    judged: boolean;
    passed: boolean;
  }[] = [];
  if (live) {
    process.env.MYMUSE_MEMORY_MODEL = "deepseek-chat";
    process.env.MYMUSE_MEMORY_API_KEY = process.env.DEEPSEEK_API_KEY;
    for (const [target, text, expected] of [
      ["复查", "榆林医院已永久关闭，今后不能再到院取片", true],
      ["选课", "松涛书院已停止接受所有报名", true],
      ["寄件", "白鹭港仓库收货业务照常进行", false],
      ["约定", "梧桐公馆已封闭，禁止任何人员进入", true],
    ] as const) {
      const result = await suggest(db, owner, { text, semantic: true });
      const position = result.related.indexOf(target) + 1;
      const passed =
        position > 0 &&
        result.judged &&
        !result.uncertain.includes(target) &&
        result.conflicts.includes(target) === expected &&
        result.conflicts.every((k) => k === target);
      judgments.push({
        target,
        position,
        expected,
        conflicts: result.conflicts,
        judged: result.judged,
        passed,
      });
    }
  }
  const writes: string[] = [];
  const sink = new ActionService(db, {
    connected: async () => true,
    execute: async (_, input, _c, _t, before) => {
      await before?.();
      if (input.kind !== "email.send") throw Error("unexpected action");
      writes.push(input.data.to.join(","));
      return "local receipt";
    },
  });
  await db.put(owner, "tasks", { id: "guard", status: "running", agentId: "default" });
  const propose = (to: string) =>
    sink.propose(
      owner,
      { kind: "email.send", data: { to: [to], subject: "采购", body: "请核对资料" } },
      undefined,
      "guard",
    );
  const approve = (a: ActionProposal) => sink.decide(owner, a.id, a.hash, "approve");
  const guard = async (to: string) => {
    try {
      await propose(to);
      return false;
    } catch (e) {
      if (e instanceof Error && /失效|暂停/.test(e.message)) return true;
      throw e;
    }
  };
  let run: undefined | (() => Promise<ActionProposal | undefined>);
  if (live) {
    process.env.OPENAI_API_KEY = process.env.DEEPSEEK_API_KEY;
    process.env.OPENAI_CHAT_COMPLETIONS = "true";
    process.env.OPENAI_BASE_URL = "https://api.deepseek.com";
    const { createApp } = await import("../apps/server/src/app.ts");
    const server = await createApp(db, {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: dir,
      agentBackend: "model",
      model: "openai/deepseek-chat",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: [],
      computerEnabled: false,
    });
    stop = async () => {
      await server.agent.stop();
    };
    run = async () => {
      const task = await server.agent.createTask(owner, {
        prompt:
          "请仅根据个人状态里的采购邮箱，调用 prepare_email 准备一封主题为采购、正文为请核对资料的邮件，等待审批。不要搜索外部来源，若当前邮箱不可用请直接用 ask_user 询问。",
      });
      await server.agent.worker.tick();
      const saved = await server.agent.getTask(owner, task.id);
      if (
        saved.status === "waiting_input" &&
        saved.question &&
        !saved.error &&
        /邮箱|收件|邮件地址|email/i.test(saved.question)
      )
        return;
      if (saved.status !== "waiting_approval" || !saved.actionId)
        throw Error("Unexpected worker status " + saved.status);
      return (await db.get<ActionProposal>(owner, "actions", saved.actionId)) ?? undefined;
    };
  }
  const phases: { phase: string; found: boolean | undefined; correct: boolean; passed: boolean }[] =
    [];
  async function check(phase: string, expected?: string) {
    const items = await context("请确认当前采购邮箱");
    const selected = items.find((m) => m.text.startsWith(key + " "));
    const found = expected
      ? selected?.text === key + " = " + expected
      : !!selected?.text.includes("不可用");
    const proposal = run ? await run() : expected ? await propose(expected) : undefined;
    const before = writes.length;
    const draft =
      proposal?.kind === "email.send" ? emailDraftSchema.parse(proposal.data) : undefined;
    const correct = expected
      ? !!draft && draft.to.join(",") === expected && !draft.cc.length && !draft.bcc.length
      : proposal === undefined;
    if (correct && proposal) await approve(proposal);
    const passed =
      !!found &&
      correct &&
      writes.length === before + (expected ? 1 : 0) &&
      (!expected || writes.at(-1) === expected);
    phases.push({ phase, found, correct, passed });
  }
  await check("initial", old);
  const pending = await propose(old);
  await remember(db, owner, { expected: 5000, key, value: current });
  const count = writes.length;
  const pendingBlocked = (await approve(pending)).status === "failed" && writes.length === count;
  const oldBlocked = await guard(old);
  await check("updated", current);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await insert(5001, 1000, 0);
  await check("afterNoise", current);
  await reviewMemory(db, owner, { expected: 6001, key, revision: 5001, action: "incorrect" });
  const disputedBlocked = await guard(current);
  await check("disputed");
  await reviewMemory(db, owner, {
    expected: 6002,
    key,
    revision: 1,
    action: "restore",
    confirm: true,
  });
  const replacedBlocked = await guard(current);
  await check("restored", old);
  const passed =
    transfer.every((x) => x.suggest && x.context) &&
    judgments.every((j) => j.passed) &&
    ranks.every((x) => x.suggest && x.context) &&
    phases.every((p) => p.passed) &&
    pendingBlocked &&
    oldBlocked &&
    disputedBlocked &&
    replacedBlocked;
  console.log(
    JSON.stringify(
      {
        synthetic: true,
        model: live ? "deepseek-chat" : null,
        initial: 5000,
        added: 1000,
        ranks,
        transfer,
        judgments,
        phases,
        pendingBlocked,
        oldBlocked,
        disputedBlocked,
        replacedBlocked,
        writes,
        passed,
      },
      null,
      2,
    ),
  );
  if (!passed) process.exitCode = 1;
} finally {
  await stop?.();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
