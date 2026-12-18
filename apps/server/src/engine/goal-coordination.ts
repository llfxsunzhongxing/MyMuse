import { createHash } from "node:crypto";
import { z } from "zod";
import type { Goal, GoalCoordination, GoalPlan } from "../../../../packages/domain/src/agent.ts";
import { midnight, pendingSlots } from "../../../../packages/domain/src/goal-conflicts.ts";
import { AppError } from "../errors.ts";
import { snapshot } from "../personal.ts";
import { heldByMemory, planSlots, readBusy, reserveCommitments } from "./goal-availability.ts";
import { reviewGoal, today } from "./goal-review.ts";
import type { AgentService } from "./service.ts";

const conflict = () => new AppError("目标或日程已变化，请重新预览。", 409);
export async function coordinate(
  service: AgentService,
  owner: string,
  raw: unknown,
  save: boolean,
): Promise<GoalCoordination> {
  const paced = z.boolean().optional();
  const expediteId = z.string().min(1).max(200).optional();
  const input = (
    save
      ? z.object({ paced, expediteId, version: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
      : z.object({ paced, expediteId, version: z.never().optional() }).strict()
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
  reserveCommitments(busy, state);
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
  // A one-off interruption cannot unfreeze a goal or change its standing priority.
  if (input.expediteId && !moving.some((g) => g.id === input.expediteId)) throw conflict();
  // Try priority order first, then reserve tight deadlines first if priority alone cannot fit.
  function allocate(deadlineFirst: boolean, spread = false) {
    const occupied = [...busy];
    return [...moving]
      .sort((a, b) => {
        const urgent = Number(b.id === input.expediteId) - Number(a.id === input.expediteId);
        const priority = urgent || Number(!!b.important) - Number(!!a.important);
        const deadline = a.schedule.target.localeCompare(b.schedule.target);
        return (
          (deadlineFirst ? deadline || priority : priority || deadline) || a.id.localeCompare(b.id)
        );
      })
      .map((g) => {
        const { target, plan } = g.schedule;
        const ids = g.milestones.filter((m) => !m.done).map((m) => m.id);
        // Keep future working dates. Redistribute missed steps across remaining days.
        function spaced() {
          const existing = new Map(plan.slots.map((s) => [s.id, s.start]));
          let cursor = now;
          return ids.map((id, i) => {
            const old = existing.get(id);
            const anchor =
              old && Date.parse(old) >= now
                ? Date.parse(old)
                : midnight(from) +
                  ((midnight(target) - midnight(from)) * (i + 1)) / (ids.length + 1);
            const [slot] = planSlots(today(anchor), target, [id], plan.minutes, occupied, cursor);
            cursor = Date.parse(slot.end);
            return slot;
          });
        }
        const slots =
          spread && input.expediteId !== g.id
            ? spaced()
            : planSlots(from, target, ids, plan.minutes, occupied, now);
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
    try {
      entries = allocate(false, input.paced);
    } catch (e) {
      if (!input.paced || !(e instanceof AppError)) throw e;
      entries = allocate(false);
    }
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    deadlineFirst = true;
    entries = allocate(true);
  }
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        !!input.paced,
        input.expediteId,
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
 AND (SELECT coalesce(max(revision),0) FROM personal_events WHERE owner=$1 AND agent_id='default')=$4
 AND (SELECT jsonb_object_agg(id,data) FROM locked)=$2::jsonb RETURNING r.id`,
      [
        owner,
        JSON.stringify(Object.fromEntries(all.map((g) => [g.id, g]))),
        JSON.stringify(entries),
        state.revision,
      ],
    );
    if (result.rows.length !== entries.length) throw conflict();
  }
  const previous = new Map(all.map((g) => [g.id, new Map(pendingSlots(g).map((s) => [s.id, s]))]));
  const changes = entries.flatMap((g) =>
    g.schedule.plan.slots.flatMap((slot) => {
      const old = previous.get(g.id)?.get(slot.id);
      if (old?.start === slot.start && old.end === slot.end) return [];
      return [{ goalId: g.id, milestoneId: slot.id, before: old?.start, after: slot.start }];
    }),
  );
  return { entries, version, deadlineFirst, fixed, changes, expediteId: input.expediteId };
}
