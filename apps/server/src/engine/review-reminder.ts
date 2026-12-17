import type { Goal } from "../../../../packages/domain/src/agent.ts";
import { reviewGoal } from "./goal-review.ts";

const week = 7 * 86400000;
// Project only the most recent checkpoint. A sleeping laptop must not replay a backlog.
export function reviewReminder(goal: Goal, date: string, isRetired: (text: string) => boolean) {
  if (!goal.schedule || goal.status !== "active" || date < goal.schedule.from) return;
  const review = reviewGoal(goal, date);
  const step = review.remaining[0];
  const next = goal.milestones.find((m) => m.id === step?.id);
  if (!step || !next || isRetired(goal.title) || isRetired(next.title)) return;
  const { from, target } = goal.schedule;
  const elapsed = Date.parse(date) - Date.parse(from);
  const weeks = Math.floor(elapsed / week);
  const weekly = new Date(Date.parse(from) + weeks * week).toISOString().slice(0, 10);
  const due = step.baseline <= date;
  const expired = date > target;
  const slot = goal.schedule.plan?.slots.find((s) => s.id === step.id);
  if (slot && due && !expired) {
    const end = Date.parse(slot.end);
    // Anchor weekly catch-up to this milestone rather than the original goal start.
    const round = Math.floor((Date.parse(date) - Date.parse(step.baseline)) / week);
    const local = new Date(end + 8 * 3600000).toISOString();
    return {
      key: "review/" + goal.id,
      version: review.version,
      due: end + round * week,
      cycle: "slot/" + slot.end + "/" + round,
      title: "阶段待确认 · " + goal.title,
      body:
        "「" +
        next.title +
        "」的计划时段已于 " +
        local.slice(5, 16).replace("T", " ") +
        " 结束（北京时间）。请核对进度，未完成可重新排期。",
      value: goal.title,
    };
  }
  const checkpoint = expired
    ? target
    : due && step.baseline >= weekly
      ? step.baseline
      : weeks
        ? weekly
        : undefined;
  const progress = goal.milestones.length - review.remaining.length;
  const title = (expired ? "目标已逾期" : due ? "核对阶段进度" : "每周复盘") + " · " + goal.title;
  const body =
    "已完成 " +
    progress +
    "/" +
    goal.milestones.length +
    "。" +
    (expired
      ? "原截止日为 " + target + "，请确认是否调整期限。"
      : "下一步「" +
        next.title +
        "」，原定 " +
        step.baseline +
        "。" +
        (review.phase === "behind" && step.suggested
          ? "建议在 " +
            step.suggested +
            " 前完成，" +
            (review.compressed
              ? "多个阶段需要同日完成，请核对期限。"
              : "总期限仍为 " + target + "。")
          : "请核对进度。"));
  return {
    key: "review/" + goal.id,
    version: review.version,
    due: checkpoint ? Date.parse(checkpoint + "T00:00:00+08:00") : Infinity,
    cycle: checkpoint ? (expired ? "expired/" : "check/") + checkpoint : undefined,
    title,
    body,
    value: goal.title,
  };
}
