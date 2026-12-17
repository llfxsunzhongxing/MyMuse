import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { coordinate } from "../apps/server/src/engine/goal-coordination.ts";
import {
  loadGoal,
  previewSchedule,
  rescheduleGoal,
  reviewGoal,
  today,
} from "../apps/server/src/engine/goal-review.ts";
import { personalView, remember, usable } from "../apps/server/src/personal.ts";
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
  const paced = !process.argv.includes("--compact");
  const clock = Date.now;
  const start = Date.parse("2026-09-01T00:00:00Z");
  let d = 0,
    revision = 0,
    slotsChecked = 0,
    confirmations = 0,
    blockedDays = 0;
  const at = (day: number) => new Date(start + day * 86400000).toISOString();
  const put = (key: string, value: string, extra = {}) =>
    remember(db, owner, { key, value, expected: revision++, from: at(d), ...extra });
  const goals: Goal[] = [];
  const add = async (title: string, important = false) => {
    const g = await agent.createGoal(owner, {
      title,
      targetDate: today(start + 89 * 86400000),
      milestones: ["准备", "执行", "复核"],
    });
    const stored = await db.get<Goal>(owner, "goals", g.id);
    if (!stored?.schedule) throw Error("missing schedule");
    stored.important = important;
    stored.schedule.plan = { source: "示例", minutes: 60, slots: [] };
    goals.push(await db.put(owner, "goals", stored));
  };
  let previousMonth = "",
    spent = 0;
  try {
    Date.now = () => start + d * 86400000;
    await add("骑行训练");
    await add("采购复核", true);
    await add("家庭维修");
    for (; d < 90; d++) {
      const date = today();
      const month = date.slice(0, 7);
      if (month !== previousMonth) {
        spent = 0;
        previousMonth = month;
      }
      if (d === 0) {
        await put("交通报销额度", "900");
        await put("运动", "每周骑行训练");
        await put("周末安排", "周末去骑行", { depends: ["运动"] });
      }
      if (d === 14) await put("身体", "膝盖受伤", { suspends: ["运动"] });
      if (d === 35) await put("身体", "已康复", { status: "retracted" });
      if (d === 46) {
        const prior = await personalView(db, owner, { valid: at(31) });
        await put("交通报销额度", "600", { from: at(30) });
        const revised = await personalView(db, owner, { valid: at(31) });
        assert.ok(prior.ledger && revised.ledger);
        assert.equal(prior.ledger.available - revised.ledger.available, 30000);
      }
      await put("交通发票:" + d, date + " 5 已通过");
      spent += 500;
      const view = await personalView(db, owner, { valid: at(d) });
      assert.equal(view.ledger?.available, (d < 46 ? 90000 : 60000) - spent);
      const held = d >= 14 && d < 35;
      const weekend = view.facts.find((f) => f.key === "周末安排");
      assert.ok(weekend);
      assert.equal(usable(weekend), !held);
      if (held) blockedDays++;
      if (d === 21) await add("紧急维修");
      if (d === 55 || d === 70)
        for (const g of goals)
          await agent.setMilestoneDone(owner, g.id, g.milestones[d === 55 ? 0 : 1].id, true);
      const expediteId = d === 21 ? goals[3].id : undefined;
      const preview = () => coordinate(agent, owner, { paced, expediteId }, false);
      if (d === 88) {
        // Sunday deadline, all working windows have elapsed. Require explicit extensions.
        await assert.rejects(preview(), /空闲时间不足/);
        for (const goal of goals) {
          const current = await loadGoal(db, owner, goal.id);
          assert.equal(current.schedule?.target, today(start + 89 * 86400000));
          const request = {
            version: reviewGoal(current).version,
            targetDate: today(start + 94 * 86400000),
            calendarMinutes: 60,
          };
          const proposed = await previewSchedule(db, owner, goal.id, request, agent);
          await rescheduleGoal(
            db,
            owner,
            goal.id,
            { ...request, previewVersion: proposed.version },
            agent,
          );
        }
      }
      let plan = await preview();
      if (d === 14)
        await assert.rejects(
          coordinate(agent, owner, { paced, expediteId: goals[0].id }, false),
          /变化/,
        );
      if (d === 21) {
        assert.equal(plan.entries[0].id, expediteId);
        await assert.rejects(
          coordinate(agent, owner, { paced, version: plan.version }, true),
          /变化/,
        );
      }
      if (d === 21 || d === 50) {
        const first = plan.entries[0].schedule.plan.slots[0];
        await db.put(owner, "events", {
          id: "urgent" + d,
          calendarId: "primary",
          start: first.start,
          end: first.end,
          allDay: false,
          timeZone: "Asia/Shanghai",
        });
        await assert.rejects(
          coordinate(agent, owner, { paced, expediteId, version: plan.version }, true),
          /变化/,
        );
        plan = await preview();
        assert.ok(
          plan.entries.every((g) =>
            g.schedule.plan.slots.every((s) => s.end <= first.start || s.start >= first.end),
          ),
        );
      }
      assert.equal(
        plan.fixed.some((g) => g.id === goals[0].id),
        held,
      );
      const slots = plan.entries
        .flatMap((e) => e.schedule.plan.slots)
        .sort((a, b) => a.start.localeCompare(b.start));
      assert.equal(slots.length, (goals.length - Number(held)) * (d < 55 ? 3 : d < 70 ? 2 : 1));
      assert.ok(
        slots.every(
          (s, i) => Date.parse(s.start) >= Date.now() && (!i || slots[i - 1].end <= s.start),
        ),
      );
      slotsChecked += slots.length;
      if (plan.changes?.length) {
        await coordinate(agent, owner, { paced, expediteId, version: plan.version }, true);
        confirmations++;
        assert.equal((await preview()).changes?.length, 0);
      }
    }
    console.log(
      JSON.stringify(
        {
          synthetic: true,
          paced,
          days: d,
          goals: goals.length,
          revision,
          deadlineExtensions: goals.length,
          slotsChecked,
          confirmations,
          blockedDays,
          passed: true,
        },
        null,
        2,
      ),
    );
  } finally {
    Date.now = clock;
  }
} finally {
  await agent.stop();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
