import type { Goal, GoalSlot } from "./agent.ts";
import type { CalendarEvent } from "./index.ts";

type Busy = Pick<CalendarEvent, "start" | "end" | "allDay">;
export const midnight = (date: string) => Date.parse(date + "T00:00:00+08:00");
export function interval(event: Busy) {
  const parse = event.allDay ? midnight : Date.parse;
  return { start: parse(event.start), end: parse(event.end) };
}
export function overlaps(busy: { start: number; end: number }, start: number, end: number) {
  return busy.start < end && start < busy.end;
}
export function pendingSlots(goal: Goal) {
  if (goal.status !== "active") return [];
  const pending = new Set(goal.milestones.filter((m) => !m.done).map((m) => m.id));
  return goal.schedule?.plan?.slots.filter((s) => pending.has(s.id)) ?? [];
}
export type Conflict = { slot: GoalSlot; reason: "日程冲突" | "目标时间重叠" };
// A partial workspace can prove a collision, never availability. Confirmation still reads the calendar.
export function goalConflicts(
  goals: Goal[],
  events: (Busy & { calendarId: string })[],
  now: number,
) {
  const conflicts = new Map<string, Conflict[]>();
  const blocks = events
    .filter((e) => e.calendarId === "primary")
    .map(interval)
    .filter((b) => b.end > now && b.start < b.end);
  const slots = goals
    .flatMap((g) =>
      pendingSlots(g).map((slot) => ({
        goal: g.id,
        slot,
        start: Date.parse(slot.start),
        end: Date.parse(slot.end),
      })),
    )
    .filter((s) => s.end > now)
    .sort((a, b) => a.start - b.start);
  for (const s of slots) {
    const reason = blocks.some((b) => overlaps(b, s.start, s.end))
      ? "日程冲突"
      : slots.some((b) => b.goal !== s.goal && overlaps(b, s.start, s.end))
        ? "目标时间重叠"
        : undefined;
    if (!reason) continue;
    const items = conflicts.get(s.goal) ?? [];
    items.push({ slot: s.slot, reason });
    conflicts.set(s.goal, items);
  }
  return conflicts;
}
