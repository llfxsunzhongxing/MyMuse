import { createHash } from "node:crypto";
import type { Store } from "./db.ts";
import { snapshot, usable } from "./personal.ts";

const hour = 3600000;
type Notice = {
  id: string;
  topic: string;
  createdAt: string;
  read: boolean;
  feedback?: "delivered" | "dismissed" | "replied" | "mute" | "resume";
};
export function nextNotice(history: Notice[], topic: string, now: number) {
  const local = new Date(now + 8 * hour);
  const date = local.toISOString().slice(0, 10);
  if (local.getUTCHours() < 8 || local.getUTCHours() >= 23) return false;
  const same = history
    .filter((n) => n.topic === topic)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const today = history.filter((n) =>
    new Date(Date.parse(n.createdAt) + 8 * hour).toISOString().startsWith(date),
  );
  if (today.length >= 3 || today.some((n) => n.topic === topic)) return false;
  if (same.find((n) => n.feedback === "mute" || n.feedback === "resume")?.feedback === "mute")
    return false;
  let misses = 0;
  for (const n of same) {
    if (n.feedback === "dismissed" || (!n.read && n.feedback === "delivered")) misses++;
    else break;
  }
  if (!same.length) return true;
  const last = same[0];
  // Unknown receipt never counts as a negative signal.
  const delay = last.read || last.feedback ? Math.min(168, 12 * 2 ** Math.min(5, misses)) : 48;
  return misses < 5 && now - Date.parse(last.createdAt) >= delay * hour;
}
export async function followGoals(db: Store, now = Date.now()) {
  const owners = await db.query<{ owner: string }>(
    "SELECT DISTINCT owner FROM personal_events WHERE agent_id='default' AND data->>'layer'='goal'",
  );
  for (const { owner } of owners.rows) {
    const state = await snapshot(db, owner, "default", new Date(now).toISOString());
    const history = (await db.list<Notice>(owner, "notifications")).filter((n) => n.topic);
    for (const f of state.facts
      .filter((f) => usable(f) && f.layer === "goal" && f.due && Date.parse(f.due) <= now)
      .sort((a, b) => String(a.due).localeCompare(String(b.due)))) {
      if (!nextNotice(history, f.key, now)) continue;
      const day = new Date(now + 8 * hour).toISOString().slice(0, 10);
      const notice = {
        id: createHash("sha256")
          .update(JSON.stringify(["follow", f.key, day]))
          .digest("hex"),
        topic: f.key,
        createdAt: new Date(now).toISOString(),
        read: false,
        title: /^承诺:[a-f0-9]{24}$/.test(f.key) ? "跟进邮件承诺" : "跟进 · " + f.key,
        body: f.nextStep || f.value,
      };
      if (await db.insertIfAbsent(owner, "notifications", notice)) history.push(notice);
    }
  }
}
