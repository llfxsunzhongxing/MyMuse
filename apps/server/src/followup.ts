import { createHash } from "node:crypto";
import type { AgentNotification, Goal } from "../../../packages/domain/src/agent.ts";
import type { Store } from "./db.ts";
import { reviewReminder } from "./engine/review-reminder.ts";
import { AppError } from "./errors.ts";
import { snapshot, usable } from "./personal.ts";

const hour = 3600000;
const dailyLimit = 3;
const localDay = (ms: number) => new Date(ms + 8 * hour).toISOString().slice(0, 10);
type Notice = {
  id: string;
  topic: string;
  goalRevision?: number;
  pushedAt?: number;
  reviewVersion?: string;
  reviewCycle?: string;
  createdAt: string;
  read: boolean;
  feedback?: "delivered" | "dismissed" | "replied" | "mute" | "resume";
};
function muted(items: Notice[]) {
  return items.find((n) => n.feedback === "mute" || n.feedback === "resume")?.feedback === "mute";
}
function byNewest(a: Notice, b: Notice) {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id);
}
function hasTopic(item: AgentNotification): item is AgentNotification & Notice {
  return !!item.topic;
}
type Reminder = {
  key: string;
  version: number | string;
  due: number;
  title: string;
  body: string;
  value: string;
  cycle?: string;
  important?: boolean;
};
const versionOf = (n: Notice) => n.goalRevision ?? n.reviewVersion;
async function remindersFor(db: Store, owner: string, now: number) {
  const state = await snapshot(db, owner, "default", new Date(now).toISOString());
  const result: Reminder[] = [];
  for (const f of state.facts) {
    if (
      f.layer !== "goal" ||
      !usable(f) ||
      !f.due ||
      state.isSuspended(f.value) ||
      state.isSuspended(f.nextStep ?? "")
    )
      continue;
    result.push({
      key: f.key,
      version: f.revision,
      due: Date.parse(f.due),
      value: f.value,
      title: /^承诺:[a-f0-9]{24}$/.test(f.key)
        ? f.source === "本人手动录入"
          ? "跟进个人承诺"
          : "跟进邮件承诺"
        : "跟进 · " + f.key,
      body: f.nextStep || f.value,
    });
  }
  const date = localDay(now);
  for (const goal of await db.listByStatus<Goal>(owner, "goals", "active")) {
    const reminder = reviewReminder(
      goal,
      date,
      (text) => state.isRetired(text) || state.isSuspended(text),
    );
    if (reminder) result.push({ ...reminder, important: goal.important });
  }
  return result;
}
export async function visibleNotifications(db: Store, owner: string, now = Date.now()) {
  const all = await db.list<AgentNotification>(owner, "notifications");
  const reminders = all.filter(hasTopic).sort(byNewest);
  if (!reminders.length) return all;
  const candidates = await remindersFor(db, owner, now);
  const visible = new Map<string, AgentNotification>();
  const groups = new Map<string, typeof reminders>();
  for (const r of reminders) {
    const items = groups.get(r.topic) ?? [];
    items.push(r);
    groups.set(r.topic, items);
  }
  for (const fact of candidates) {
    const items = groups.get(fact.key);
    if (!items) continue;
    if (muted(items)) {
      const control = items.find((n) => n.feedback === "mute");
      if (control)
        visible.set(control.id, {
          id: control.id,
          topic: fact.key,
          createdAt: control.createdAt,
          read: true,
          feedback: "mute",
          title: typeof fact.version === "number" ? "跟进提醒已暂停" : "目标复盘已暂停",
          body: fact.value,
        });
      continue;
    }
    if (fact.due > now) continue;
    const current = items.find(
      (n) => versionOf(n) === fact.version && n.reviewCycle === fact.cycle,
    );
    if (current?.reviewVersion && current.feedback !== "dismissed") {
      visible.set(current.id, { ...current, title: fact.title, body: fact.body });
      continue;
    }
    if (current && current.feedback !== "dismissed") visible.set(current.id, current);
  }
  return all.flatMap((n) => {
    const row = n.topic ? visible.get(n.id) : n;
    return row ? [row] : [];
  });
}
export async function updateNotice(
  db: Store,
  owner: string,
  id: string,
  operation: "read" | NonNullable<Notice["feedback"]>,
) {
  const item = await db.get<AgentNotification>(owner, "notifications", id);
  if (!item || (!item.topic && operation !== "read")) throw new AppError("找不到提醒。", 404);
  if (!item.topic) {
    const read = await db.compareAndSwap<AgentNotification>(
      owner,
      "notifications",
      id,
      {},
      { read: true },
    );
    if (!read) throw new AppError("找不到通知。", 404);
    return read;
  }
  const active = (await visibleNotifications(db, owner)).find((n) => n.id === id);
  if (!active) throw new AppError("跟进已变化，请刷新通知。", 409);
  if (operation === "delivered" && (item.feedback || item.read)) return active;
  if (active.feedback === "mute" && operation !== "resume") {
    if (operation === "mute" || operation === "read") return active;
    throw new AppError("此主题已暂停。", 409);
  }
  if (operation === "resume" && active.feedback !== "mute")
    throw new AppError("此主题未暂停。", 409);
  const patch =
    operation === "read"
      ? { read: true }
      : operation === "delivered"
        ? { feedback: operation }
        : { feedback: operation, read: true };
  // Exact JSON equality prevents delayed mobile receipts overwriting an explicit user choice.
  const result = await db.query<{ data: AgentNotification }>(
    `UPDATE records SET data=data||$4::jsonb,updated_at=now()
 WHERE owner=$1 AND kind='notifications' AND id=$2 AND data=$3::jsonb RETURNING data`,
    [owner, id, JSON.stringify(item), JSON.stringify(patch)],
  );
  const saved = result.rows[0]?.data;
  if (!saved) throw new AppError("提醒已更新，请刷新。", 409);

  return (await visibleNotifications(db, owner)).find((n) => n.id === id) ?? { id, read: true };
}
export function nextNotice(
  history: Notice[],
  topic: string,
  now: number,
  revision?: number | string,
) {
  const local = new Date(now + 8 * hour);
  const date = local.toISOString().slice(0, 10);
  if (local.getUTCHours() < 8 || local.getUTCHours() >= 23) return false;
  const topicHistory = history.filter((n) => n.topic === topic).sort(byNewest);
  const same =
    revision === undefined ? topicHistory : topicHistory.filter((n) => versionOf(n) === revision);
  const today = history.filter((n) =>
    new Date(Date.parse(n.createdAt) + 8 * hour).toISOString().startsWith(date),
  );
  if (today.length >= dailyLimit || today.some((n) => n.topic === topic)) return false;
  if (muted(topicHistory)) return false;
  let misses = 0;
  for (const n of same) {
    if (n.feedback === "dismissed" || (!n.read && n.feedback === "delivered")) misses++;
    else break;
  }
  if (!same.length) return true;
  const last = same[0];
  // Unknown receipt never counts as a negative signal.
  const delay = last.read || last.feedback ? Math.min(168, 12 * 2 ** Math.min(5, misses)) : 48;
  return (
    misses < 5 && now - Math.max(Date.parse(last.createdAt), last.pushedAt ?? 0) >= delay * hour
  );
}
export async function followGoals(db: Store, now = Date.now()) {
  const owners = await db.query<{ owner: string }>(
    `SELECT owner FROM personal_events WHERE agent_id='default' AND data->>'layer'='goal'
    UNION SELECT owner FROM records WHERE kind='goals' AND data->>'status'='active' AND data ? 'schedule'`,
  );
  for (const { owner } of owners.rows) {
    const candidates = await remindersFor(db, owner, now);
    const history = (await db.list<Notice>(owner, "notifications")).filter((n) => n.topic);
    const day = localDay(now);
    let used = history.filter((n) => localDay(Date.parse(n.createdAt)) === day).length;
    if (used >= dailyLimit) continue;
    // A late recovery must not be followed immediately by the next scheduled reminder.
    if (history.some((n) => n.topic.startsWith("承诺:"))) {
      const notices = new Map(history.map((n) => [n.id, n]));
      for (const job of await db.list<{ notice?: string; created: number; status: string }>(
        owner,
        "push-log",
      )) {
        const notice = job.notice && notices.get(job.notice);
        if (notice && ["sending", "ticket", "accepted", "unknown"].includes(job.status))
          notice.pushedAt = Math.max(notice.pushedAt ?? 0, job.created);
      }
    }
    // Prefer goals that have waited longest when the daily limit is reached.
    const last = new Map<number | string, number>();
    for (const n of history) {
      const version = versionOf(n);
      if (version !== undefined)
        last.set(version, Math.max(last.get(version) ?? 0, Date.parse(n.createdAt)));
    }
    for (const f of candidates
      .filter((f) => f.due <= now)
      .sort(
        (a, b) =>
          (last.get(a.version) ?? 0) - (last.get(b.version) ?? 0) ||
          a.due - (a.important ? 24 * hour : 0) - (b.due - (b.important ? 24 * hour : 0)) ||
          a.key.localeCompare(b.key),
      )) {
      if (
        f.cycle &&
        history.some(
          (n) =>
            n.topic === f.key &&
            (n.reviewCycle === f.cycle ||
              (f.cycle?.startsWith("check/") &&
                n.reviewCycle?.startsWith("check/") &&
                n.reviewCycle > f.cycle)),
        )
      )
        continue;
      if (!nextNotice(history, f.key, now, f.version)) continue;
      const notice = {
        followupSlot: day + "/" + used,
        id: createHash("sha256")
          .update(JSON.stringify(["follow", f.key, day]))
          .digest("hex"),
        topic: f.key,
        ...(typeof f.version === "number"
          ? { goalRevision: f.version }
          : { reviewVersion: f.version, reviewCycle: f.cycle }),
        createdAt: new Date(now).toISOString(),
        read: false,
        title: f.title,
        body: f.body,
      };
      // Another worker can win either the topic or the slot. Never continue with a stale count.
      if (!(await db.insertIfAbsent(owner, "notifications", notice))) break;
      history.push(notice);
      if (++used >= dailyLimit) break;
    }
  }
}
