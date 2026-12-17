import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { coordinate } from "../apps/server/src/engine/goal-coordination.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import { personalView, remember } from "../apps/server/src/personal.ts";
import type { Goal } from "../packages/domain/src/agent.ts";

process.env.MYMUSE_EMBEDDED_DB = "true";
const owner = "portfolio";
const db = await createStore();
const dir = await mkdtemp(join(tmpdir(), "mymuse-portfolio-"));
const { agent } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 8787,
  publicUrl: "http://localhost:8787",
  allowedOrigins: [],
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  agentBackend: "model",
  dataDir: dir,
  computerEnabled: false,
});
try {
  const checks: Record<string, boolean> = {};
  const day = (n: number) => today(Date.now() + n * 86400000);
  const goals: Goal[] = [];
  for (const [i, title] of ["骑行训练", "项目采购", "差旅复核"].entries()) {
    const g = await agent.createGoal(owner, {
      title,
      targetDate: day(35 + i),
      milestones: ["第一阶段", "第二阶段", "第三阶段"],
    });
    const stored = await db.get<Goal>(owner, "goals", g.id);
    if (!stored?.schedule) throw Error("missing goal");
    stored.important = i === 1;
    stored.schedule.plan = { source: "示例", minutes: 60, slots: [] };
    goals.push(await db.put(owner, "goals", stored));
  }
  const preview = () => coordinate(agent, owner, {}, false);
  const save = async () => {
    const plan = await preview();
    return coordinate(agent, owner, { version: plan.version }, true);
  };
  const planned = await save();
  checks.priority = planned.entries[0].id === goals[1].id;
  const slots = planned.entries
    .flatMap((e) => e.schedule.plan?.slots ?? [])
    .sort((a, b) => a.start.localeCompare(b.start));
  checks.noOverlap = slots.length === 9 && slots.every((s, i) => !i || slots[i - 1].end <= s.start);
  const create = (g: Goal, i: number, id: string) =>
    agent.createTask(
      owner,
      {
        kind: "finance",
        goalId: g.id,
        milestoneId: g.milestones[i].id,
        prompt: g.title + "阶段开支分析",
        input: { csv: "date,description,amount,category\n2026-09-01,Materials,54.20,Work" },
      },
      id,
    );
  const before = await preview();
  const queued = await create(goals[0], 0, "queued-before-change");
  await remember(db, owner, { expected: 0, key: "运动", value: "每周骑行训练" });
  await remember(db, owner, { expected: 1, key: "身体", value: "膝盖受伤", suspends: ["运动"] });
  try {
    await coordinate(agent, owner, { version: before.version }, true);
    checks.rejectStale = false;
  } catch (e) {
    checks.rejectStale = e instanceof Error && e.message.includes("变化");
  }
  const held = await save();
  checks.held = held.fixed.some((g) => g.id === goals[0].id) && held.entries.length === 2;
  await agent.worker.tick();
  const stopped = await agent.getTask(owner, queued.id);
  checks.stopQueued = stopped.status === "waiting_input" && !stopped.artifactIds.length;
  const outputs = new Set<string>();
  for (let i = 0; i < 3; i++) {
    if (i === 1) {
      await remember(db, owner, { expected: 2, key: "身体", value: "已康复", status: "retracted" });
      checks.resumed = (await save()).entries.length === 3;
      await agent.answer(owner, queued.id, "已核对，请继续");
    }
    const jobs = [];
    for (const g of goals) {
      if (i === 0 && g === goals[0]) continue;
      for (const n of i === 1 && g === goals[0] ? [0, 1] : [i]) {
        const id = g === goals[0] && n === 0 ? "queued-before-change" : g.id + "-" + n;
        const job = await create(g, n, id);
        jobs.push({ g, n, job, id });
      }
    }
    for (const { g, n, job, id } of jobs) {
      for (
        let k = 0;
        k < jobs.length && (await agent.getTask(owner, job.id)).status === "queued";
        k++
      )
        await agent.worker.tick();
      const done = await agent.getTask(owner, job.id);
      if (done.status !== "succeeded" || done.artifactIds.length !== 1)
        throw Error("worker did not produce exactly one artifact: " + done.status);
      outputs.add(done.artifactIds[0]);
      const replay = await create(g, n, id);
      checks["round" + i] =
        (checks["round" + i] ?? true) && replay.id === job.id && replay.status === "succeeded";
      await agent.setMilestoneDone(owner, g.id, g.milestones[n].id, true);
    }
    if (i < 2) {
      const next = await save();
      checks["remaining" + i] =
        next.entries.flatMap((g) => g.schedule.plan?.slots ?? []).length === (i === 0 ? 4 : 3);
    }
  }
  checks.outputs = outputs.size === 9 && (await db.list(owner, "tasks")).length === 9;
  checks.complete = (await db.list<Goal>(owner, "goals")).every((g) =>
    g.milestones.every((s) => s.done),
  );
  let revision = 0;
  const put = (key: string, value: string, from: string, more = {}) =>
    remember(db, "months", { key, value, from, expected: revision++, ...more });
  const start = "2026-11-01T00:00:00+08:00";
  await put("交通报销额度", "800", start);
  await put("交通发票:A", "2026-11-16 50 待审批", start);
  await put("交通发票:B", "2026-11-26 100 未提交", start);
  await put("资格", "有效", start);
  await put("递交申请", "递交材料", start, {
    layer: "goal",
    depends: ["资格"],
    due: "2026-11-28T09:00:00+08:00",
  });
  const original = await put("交通发票:C", "2026-12-01 80 已通过", "2026-12-01T00:00:00+08:00");
  const view = (valid: string, known?: string) => personalView(db, "months", { valid, known });
  const nov = await view("2026-11-30T15:59:59Z");
  const dec = await view("2026-11-30T16:00:00Z");
  checks.rollover =
    nov.ledger?.available === 75000 &&
    !nov.monthly.carry.length &&
    dec.ledger?.available === 72000 &&
    dec.monthly.carry[0]?.open.length === 1 &&
    dec.monthly.carry[0]?.pending.length === 1 &&
    dec.monthly.carry[0]?.overdue === 1;
  await put("交通报销额度", "500", "2026-12-01T00:00:00+08:00");
  await put("资格", "过期", "2026-12-03T00:00:00+08:00", { status: "retracted" });
  await put("交通发票:A", "2026-11-16 50 已通过", "2026-12-20T00:00:00+08:00");
  const end = "2026-12-31T23:59:59+08:00";
  const corrected = await view(end);
  const past = await view(end, original.known);
  checks.correction =
    past.ledger?.available === 72000 &&
    corrected.ledger?.available === 42000 &&
    past.monthly.carry[0]?.pending.length === 1 &&
    corrected.monthly.carry[0]?.pending.length === 0 &&
    corrected.monthly.carry[0]?.review.length === 1;
  await put("递交申请", "已撤回", "2027-01-01T00:00:00+08:00", {
    layer: "goal",
    status: "retracted",
  });
  const jan = await view("2027-01-01T00:00:00+08:00");
  checks.yearBoundary =
    jan.ledger?.available === 50000 &&
    jan.monthly.carry.length === 1 &&
    jan.monthly.carry[0].unsubmitted.length === 1 &&
    !jan.monthly.carry[0].review.length;
  const passed = Object.values(checks).every(Boolean);
  console.log(
    JSON.stringify({ synthetic: true, goals: 3, milestones: 9, checks, passed }, null, 2),
  );
  if (!passed) process.exitCode = 1;
} finally {
  await agent.stop();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
