import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmedPlan, targetCurrent } from "../src/agenda-plan.ts";

const plan = {
  value: "还书",
  version: "v",
  slot: { id: "承诺:7", start: "2026-12-07T01:00:00Z", end: "2026-12-07T01:30:00Z" },
};
const fact = {
  key: "承诺:7",
  value: "还书",
  due: "2026-12-07T09:00:00+08:00",
  status: "active",
  blocked: [],
  revision: 9,
};
test("a missing acknowledgement is resolved only by the previewed task and same slot", () => {
  assert.equal(confirmedPlan(plan, [fact]), true);
  for (const changes of [
    { key: "承诺:8" },
    { value: "办卡" },
    { due: "2026-12-07T10:00:00+08:00" },
    { status: "done" },
    { blocked: ["暂停"] },
  ]) {
    assert.equal(confirmedPlan(plan, [{ ...fact, ...changes }]), false);
  }
});
test("retiming requires a newer revision and old targets cannot be silently reused", () => {
  assert.equal(confirmedPlan(plan, [fact], fact), false);
  const next = { ...fact, revision: 10 };
  assert.equal(confirmedPlan(plan, [next], fact), true);
  assert.equal(targetCurrent(fact, [next]), false);
  assert.equal(targetCurrent(fact, [fact]), true);
});
