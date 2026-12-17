import assert from "node:assert/strict";
import { test } from "node:test";
import { planSlots } from "../apps/server/src/engine/goal-availability.ts";
import type { Goal } from "../packages/domain/src/agent.ts";
import { goalConflicts } from "../packages/domain/src/goal-conflicts.ts";

test("Beijing work blocks skip lunch, weekends, all-day events and elapsed starts", () => {
  const slots = planSlots(
    "2026-12-18",
    "2026-12-22",
    ["a", "b", "c"],
    90,
    [
      { allDay: true, start: "2026-12-21", end: "2026-12-22" },
      { allDay: false, start: "2026-12-18T15:30:00+08:00", end: "2026-12-19T02:00:00+08:00" },
    ],
    Date.parse("2026-12-18T10:31:00+08:00"),
  );
  assert.deepEqual(
    slots.map((s) => s.start),
    ["2026-12-18T06:00:00.000Z", "2026-12-22T01:00:00.000Z", "2026-12-22T02:30:00.000Z"],
  );
});
test("no partial schedule or malformed busy intervals", () => {
  assert.throws(() => planSlots("2026-12-19", "2026-12-20", ["a"], 30, [], 0), /空闲/);
  assert.throws(
    () =>
      planSlots(
        "2026-12-18",
        "2026-12-18",
        ["a"],
        30,
        [{ start: "?", end: "?", allDay: false }],
        0,
      ),
    /异常/,
  );
});

test("only unfinished, visible overlaps are flagged; boundary touches and removed meetings clear", () => {
  const start = "2026-12-18T01:00:00Z",
    end = "2026-12-18T02:00:00Z";
  const goal: Goal = {
    id: "a",
    title: "A",
    description: "",
    status: "active",
    category: "学习",
    createdAt: start,
    milestones: [{ id: "one", title: "one", done: false }],
    schedule: {
      from: "2026-12-18",
      target: "2026-12-19",
      plan: { minutes: 60, source: "示例", slots: [{ id: "one", start, end }] },
    },
  };
  const event = { calendarId: "primary", start, end, allDay: false, title: "secret" };
  const conflicts = (events: (typeof event)[]) => goalConflicts([goal], events, 0);
  assert.equal(conflicts([event, event]).get("a")?.length, 1);
  assert.ok(!JSON.stringify([...conflicts([event])]).includes("secret"));
  assert.equal(conflicts([]).size, 0);
  assert.equal(
    conflicts([
      { ...event, calendarId: "other" },
      { ...event, start: end, end: "2026-12-18T03:00:00Z" },
    ]).size,
    0,
  );
  assert.equal(
    conflicts([{ ...event, allDay: true, start: "2026-12-18", end: "2026-12-19" }]).size,
    1,
  );
  assert.equal(goalConflicts([goal], [event], Date.parse(end)).size, 0);
  const second = { ...goal, id: "b" };
  assert.equal(goalConflicts([goal, second], [], 0).size, 2);
  assert.equal(goalConflicts([goal, { ...second, status: "paused" }], [], 0).size, 0);
  goal.milestones[0].done = true;
  assert.equal(conflicts([event]).size, 0);
});
