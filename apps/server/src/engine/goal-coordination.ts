import { createHash } from "node:crypto";
import { z } from "zod";
import type { Goal, GoalCoordination, GoalPlan } from "../../../../packages/domain/src/agent.ts";
import { pendingSlots } from "../../../../packages/domain/src/goal-conflicts.ts";
import { AppError } from "../errors.ts";
import { snapshot } from "../personal.ts";
import { heldByMemory, planSlots, readBusy } from "./goal-availability.ts";
import { reviewGoal, today } from "./goal-review.ts";
import type { AgentService } from "./service.ts";

const conflict = () => new AppError("目标或日程已变化，请重新预览。", 409);
export async function coordinate(
  service: AgentService,
  owner: string,
  raw: unknown,
  save: boolean,
): Promise<GoalCoordination> {
  const input = (
    save
      ? z.object({ version: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
      : z.object({ version: z.never().optional() }).strict()
  ).parse(raw);
  const all = (await service.db.listByStatus<Goal>(owner, "goals", "active"))
    .filter(
      (g): g is Goal & { schedule: NonNullable<Goal["schedule"]> & { plan: GoalPlan } } =>
        !!g.schedule?.plan,
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  const from = today();
  const groups = all.filter((g) => g.schedule.target >= from && g.milestones.some((m) => !m.done));
  if (!groups.length)
    throw new AppError("没有可协调的日历排期，请先设置阶段时间或更新过期目标。", 422);
  const until = groups
    .map((g) => g.schedule.target)
    .sort()
    .slice(-1)[0];
  const { busy, source, connectionId } = await readBusy(service, owner, from, until);
  const state = await snapshot(service.db, owner);
  const now = Date.now();
  if (today(now) !== from) throw conflict();
  const fixed: GoalCoordination["fixed"] = [];
  const moving = groups.filter((g) => {
    const slots = pendingSlots(g);
    if (
      !heldByMemory(g, state) &&
      !slots.some((s) => Date.parse(s.start) <= now && Date.parse(s.end) > now)
    )
      return true;
    fixed.push({ id: g.id, title: g.title });
    for (const slot of slots) busy.push({ ...slot, allDay: false });
    return false;
  });
  if (!moving.length) throw new AppError("暂无可调整计划，请核对进行中的时段和个人状态。", 422);
  // Try priority order first, then reserve tight deadlines first if priority alone cannot fit.
  function allocate(deadlineFirst: boolean) {
    const occupied = [...busy];
    return [...moving]
      .sort((a, b) => {
        const priority = Number(!!b.important) - Number(!!a.important);
        const deadline = a.schedule.target.localeCompare(b.schedule.target);
        return (
          (deadlineFirst ? deadline || priority : priority || deadline) || a.id.localeCompare(b.id)
        );
      })
      .map((g) => {
        const { target, plan } = g.schedule;
        const ids = g.milestones.filter((m) => !m.done).map((m) => m.id);
        const slots = planSlots(from, target, ids, plan.minutes, occupied, now);
        for (const slot of slots) occupied.push({ ...slot, allDay: false });
        return {
          id: g.id,
          title: g.title,
          important: !!g.important,
          schedule: {
            from,
            target,
            completedAtStart: g.milestones.filter((m) => m.done).map((m) => m.id),
            plan: { source, minutes: plan.minutes, slots },
          },
        };
      });
  }
  let deadlineFirst = false;
  let entries: ReturnType<typeof allocate>;
  try {
    entries = allocate(false);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    deadlineFirst = true;
    entries = allocate(true);
  }
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        connectionId,
        state.stamp,
        from,
        all.map((g) => [g.id, g.title, reviewGoal(g).version]),
        entries,
        fixed,
        deadlineFirst,
      ]),
    )
    .digest("hex");
  if (save) {
    if (input.version !== version) throw conflict();
    // Lock in the same order across workers. No goal is updated unless every snapshot matches.
    const result = await service.db.query(
      `WITH locked AS MATERIALIZED (
 SELECT id,data FROM records WHERE owner=$1 AND kind='goals' AND data->>'status'='active'
 AND data->'schedule' ? 'plan' ORDER BY id FOR UPDATE
 ), updates AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS p(id text,schedule jsonb))
 UPDATE records r SET data=jsonb_set(r.data,'{schedule}',u.schedule),updated_at=now()
 FROM updates u WHERE r.owner=$1 AND r.kind='goals' AND r.id=u.id
 AND (SELECT jsonb_object_agg(id,data) FROM locked)=$2::jsonb RETURNING r.id`,
      [
        owner,
        JSON.stringify(Object.fromEntries(all.map((g) => [g.id, g]))),
        JSON.stringify(entries),
      ],
    );
    if (result.rows.length !== entries.length) throw conflict();
  }
  return { entries, version, deadlineFirst, fixed };
}
