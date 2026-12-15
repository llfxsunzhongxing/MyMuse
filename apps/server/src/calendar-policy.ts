import type { CalendarEvent } from "../../../packages/domain/src/index.ts";
import { type Fact, usable } from "./personal.ts";

type EventRef = Pick<CalendarEvent, "id" | "title">;
const canonical = (v: string) => v.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
// Only explicit user facts carry scheduling policy. Calendar text never supplies a rule.
export function calendarPolicy(facts: Fact[], event: EventRef) {
  const keys = ["固定会议", "可改期会议"];
  const matches = facts.filter(
    (f) =>
      f.layer === "fact" &&
      keys.includes(f.key) &&
      f.status !== "retracted" &&
      f.value.split(/[\n;；]/).some((name) => {
        const s = name.trim();
        if (!s) return false;
        return s.startsWith("#")
          ? s.slice(1) === event.id
          : canonical(s) === canonical(event.title);
      }),
  );
  if (!matches.length) return undefined;
  const fixed = matches.find((f) => f.key === "固定会议" && usable(f));
  if (fixed) return { decision: "keep" as const, revision: fixed.revision };
  const unclear = matches.find((f) => !usable(f));
  if (unclear) return { decision: "confirm" as const, revision: unclear.revision };
  return { decision: "suggest_reschedule" as const, revision: matches[0].revision };
}
