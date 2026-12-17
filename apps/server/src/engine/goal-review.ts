import { createHash } from "node:crypto";
import { z } from "zod";
import type { Goal, GoalReview } from "../../../../packages/domain/src/agent.ts";
import type { Store } from "../db.ts";
import { AppError } from "../errors.ts";
import { availablePlan } from "./goal-availability.ts";
import type { AgentService } from "./service.ts";

const day = 86400000;
export const today = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0, 10);
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / day);
const add = (start: string, n: number) =>
  new Date(Date.parse(start) + n * day).toISOString().slice(0, 10);
export function scheduleFor(target: string, from = today()) {
  z.iso.date().parse(target);
  if (target < from) throw new AppError("目标截止日不能早于今天。", 422);
  return { from, target };
}
export function reviewGoal(goal: Goal, asOf = today()): GoalReview {
  const { schedule, milestones, status } = goal;
  const pending = milestones.filter((m) => !m.done);
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        goal.id,
        status,
        schedule?.from,
        schedule?.target,
        schedule?.completedAtStart,
        ...(goal.important ? ["important"] : []),
        milestones.map((m) => [m.id, m.title, m.done]),
        ...(schedule?.plan
          ? [
              schedule.plan.source,
              schedule.plan.minutes,
              schedule.plan.slots.map((s) => [s.id, s.start, s.end]),
            ]
          : []),
      ]),
    )
    .digest("hex");
  const base = { asOf, version, compressed: false, remaining: [] };
  if (status !== "active") return { ...base, phase: status };
  if (!milestones.length) return { ...base, phase: "needs_steps" };
  if (!pending.length) return { ...base, phase: "awaiting_confirmation" };
  if (!schedule) return { ...base, phase: "unscheduled", nextId: pending[0].id };
  const { from, target } = schedule;
  // Use calendar dates, never the host time zone. Original targets remain anchored to the start.
  const steps = milestones.filter((m) => !m.done || !schedule.completedAtStart?.includes(m.id));
  const plan = schedule.plan;
  const dates = new Map(plan?.slots.map((s) => [s.id, today(Date.parse(s.start))]));
  const baseline = steps
    .map((m, i) => ({
      ...m,
      baseline:
        dates.get(m.id) ?? add(from, Math.ceil((days(from, target) * (i + 1)) / steps.length)),
    }))
    .filter((m) => !m.done);
  const overdue = asOf > target;
  const behind = baseline[0].baseline < asOf;
  const span = days(asOf, target);
  const remaining = baseline.map(({ id, baseline }, i) => ({
    id,
    baseline,
    suggested: overdue
      ? undefined
      : behind
        ? add(asOf, Math.ceil(((span + 1) * (i + 1)) / pending.length) - 1)
        : baseline,
  }));
  return {
    ...base,
    phase: overdue ? "overdue" : behind ? "behind" : "on_track",
    remaining,
    ...(plan ? { plan } : {}),
    nextId: pending[0].id,
    compressed: !overdue && new Set(remaining.map((m) => m.suggested)).size < remaining.length,
    reviewOn: behind
      ? asOf
      : [
          add(from, 7 * Math.max(1, Math.ceil(days(from, asOf) / 7))),
          baseline[0].baseline,
        ].sort()[0],
  };
}
export async function loadGoal(db: Store, owner: string, id: string) {
  const goal = await db.get<Goal>(owner, "goals", id);
  if (!goal) throw new AppError("未找到目标。", 404);
  return goal;
}
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scheduleRequest = z
  .object({
    version: digest,
    targetDate: z.iso.date(),
    calendarMinutes: z.union([z.literal(30), z.literal(60), z.literal(90)]).optional(),
  })
  .strict();
const conflict = () => new AppError("目标或进度已变化，请重新核对。", 409);
async function draftSchedule(
  goal: Goal,
  { version, targetDate, calendarMinutes }: z.infer<typeof scheduleRequest>,
  owner: string,
  service?: AgentService,
) {
  const from = today();
  if (goal.status !== "active" || reviewGoal(goal, from).version !== version) throw conflict();
  if (calendarMinutes && !service) throw new AppError("日历服务不可用。", 503);
  const schedule = {
    ...scheduleFor(targetDate, from),
    ...(calendarMinutes && service
      ? { plan: await availablePlan(service, owner, goal, from, targetDate, calendarMinutes) }
      : {}),
    completedAtStart: goal.milestones.filter((m) => m.done).map((m) => m.id),
  };
  return { schedule, review: reviewGoal({ ...goal, schedule }, from) };
}
export async function previewSchedule(
  db: Store,
  owner: string,
  id: string,
  raw: unknown,
  service?: AgentService,
) {
  const request = scheduleRequest.parse(raw);
  return (await draftSchedule(await loadGoal(db, owner, id), request, owner, service)).review;
}
export async function rescheduleGoal(
  db: Store,
  owner: string,
  id: string,
  raw: unknown,
  service?: AgentService,
) {
  const request = scheduleRequest.extend({ previewVersion: digest.optional() }).parse(raw);
  const goal = await loadGoal(db, owner, id);
  if (request.calendarMinutes && !request.previewVersion)
    throw new AppError("请先预览日历排期。", 409);
  const { schedule, review } = await draftSchedule(goal, request, owner, service);
  if (request.previewVersion && request.previewVersion !== review.version)
    throw new AppError("排期预览已失效，请重新预览。", 409);
  const saved = await db.query<{ data: Goal }>(
    `UPDATE records SET data=data||$4::jsonb,updated_at=now()
 WHERE owner=$1 AND kind='goals' AND id=$2 AND data=$3::jsonb RETURNING data`,
    [owner, id, JSON.stringify(goal), JSON.stringify({ schedule })],
  );
  if (!saved.rows.length) throw conflict();
  const updated = saved.rows[0].data;
  return { ...updated, review: reviewGoal(updated) };
}

export async function scheduleStamp(
  db: Store,
  owner: string,
  task: { goalId?: string; milestoneId?: string; recoveryVersion?: string } | null,
  now: number,
) {
  if (!task?.goalId) return;
  const goal = await db.get<Goal>(owner, "goals", task.goalId);
  if (!goal?.schedule) return;
  const review = reviewGoal(goal, today(now));
  if (
    (task.recoveryVersion && task.recoveryVersion !== review.version) ||
    goal.status !== "active" ||
    today(now) > goal.schedule.target ||
    review.phase === "awaiting_confirmation" ||
    (task.milestoneId && !review.remaining.some((step) => step.id === task.milestoneId))
  )
    throw new AppError("目标已暂停、过期或阶段已变更，请核对后重新准备。", 409);
  return createHash("sha256")
    .update(JSON.stringify([review.version, task.milestoneId]))
    .digest("hex");
}
