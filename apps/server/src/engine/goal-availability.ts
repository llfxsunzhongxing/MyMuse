import type { Goal, GoalSlot } from "../../../../packages/domain/src/agent.ts";
import {
  interval,
  midnight,
  overlaps,
  pendingSlots,
} from "../../../../packages/domain/src/goal-conflicts.ts";
import type { CalendarEvent } from "../../../../packages/domain/src/index.ts";
import { AppError } from "../errors.ts";
import { snapshot, usable } from "../personal.ts";
import { requireAutonomousEgress } from "./external-content.ts";
import type { AgentService } from "./service.ts";

const day = 86400000;
const minute = 60000;

type Busy = Pick<CalendarEvent, "start" | "end" | "allDay">;

export function planSlots(
  from: string,
  target: string,
  ids: string[],
  minutes: number,
  events: Busy[],
  now: number,
): GoalSlot[] {
  // All-day blocks follow the printed calendar date, with an exclusive end.
  const busy = events.map((e) => {
    const { start, end } = interval(e);
    if (!(end > start)) throw new AppError("日历时间异常，请核对日程。", 422);
    return { start, end };
  });
  const slots: GoalSlot[] = [];
  let cursor = now;
  for (let d = midnight(from); d <= midnight(target) && slots.length < ids.length; d += day) {
    const weekday = new Date(d + 8 * 60 * minute).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const [open, close] of [
      [9, 12],
      [14, 18],
    ]) {
      for (
        let start = d + open * 60 * minute;
        start + minutes * minute <= d + close * 60 * minute && slots.length < ids.length;
        start += 30 * minute
      ) {
        const end = start + minutes * minute;
        if (start < cursor || busy.some((b) => overlaps(b, start, end))) continue;
        slots.push({
          id: ids[slots.length],
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
        });
        cursor = end;
      }
    }
  }
  if (slots.length !== ids.length)
    throw new AppError("空闲时间不足，请缩短阶段时长或延后截止日。", 422);
  return slots;
}

export function heldByMemory(goal: Goal, state: Awaited<ReturnType<typeof snapshot>>) {
  const fields = [
    goal.title,
    goal.description,
    ...goal.milestones.filter((m) => !m.done).map((m) => m.title),
  ];
  return fields.some((text) => state.isSuspended(text) || state.isRetired(text));
}
export function reserveCommitments(busy: Busy[], state: Awaited<ReturnType<typeof snapshot>>) {
  for (const f of state.facts)
    if (f.layer === "goal" && usable(f) && f.due && f.key.startsWith("承诺:"))
      busy.push({
        start: f.due,
        end: new Date(Date.parse(f.due) + 1800000).toISOString(),
        allDay: false,
      });
}
export async function availablePlan(
  service: AgentService,
  owner: string,
  goal: Goal,
  from: string,
  target: string,
  minutes: number,
) {
  const ids = goal.milestones.filter((m) => !m.done).map((m) => m.id);
  if (!ids.length) throw new AppError("没有待安排的阶段。", 422);
  const { busy, source } = await readBusy(service, owner, from, target);
  const state = await snapshot(service.db, owner);
  reserveCommitments(busy, state);
  if (heldByMemory(goal, state))
    throw new AppError("目标涉及已暂停的安排或旧地址，请先核对个人状态。", 409);
  for (const other of await service.db.list<Goal>(owner, "goals")) {
    if (other.id !== goal.id)
      for (const slot of pendingSlots(other)) busy.push({ ...slot, allDay: false });
  }
  return { minutes, source, slots: planSlots(from, target, ids, minutes, busy, Date.now()) };
}
export async function readBusy(service: AgentService, owner: string, from: string, target: string) {
  if (midnight(target) - midnight(from) >= 90 * day)
    throw new AppError("日历排期最多覆盖 90 天（含今天）。", 422);
  const live = service.config.mode === "live";
  if (live) await requireAutonomousEgress(service.platform, owner);
  const connection = await service.workspace.connection(owner);
  if (!connection) throw new AppError("请先连接主日历，或改用按天分配。", 409);
  const page = await service.workspace.eventsPage(owner, {
    calendarId: "primary",
    timeMin: new Date(midnight(from)).toISOString(),
    timeMax: new Date(midnight(target) + day).toISOString(),
  });
  if (!page || connection.id !== (await service.workspace.connection(owner))?.id)
    throw new AppError("日历连接有变化，请重新预览。", 409);
  if (page.truncated) throw new AppError("日历结果不完整，请缩短排期范围。", 422);
  return {
    busy: page.events.map(({ start, end, allDay }) => ({ start, end, allDay })),
    connectionId: connection.id,
    source: live ? "Google" : "示例",
  };
}
