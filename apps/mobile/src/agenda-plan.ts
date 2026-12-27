export type Plan = {
  version: string;
  slot: { id: string; start: string; end: string };
  value: string;
};
type Row = {
  key: string;
  value: string;
  due?: string;
  revision: number;
  status: string;
  blocked: string[];
};

// A lost response is not evidence that a write failed. Only the preview's
// server-assigned key and slot can confirm it. Never match on the title alone.
export function confirmedPlan(plan: Plan, facts: Row[], prior?: Pick<Row, "key" | "revision">) {
  return facts.some(
    (f) =>
      f.key === plan.slot.id &&
      f.status === "active" &&
      !f.blocked.length &&
      f.value === plan.value &&
      !!f.due &&
      Date.parse(f.due) === Date.parse(plan.slot.start) &&
      (!prior || (f.key === prior.key && f.revision > prior.revision)),
  );
}
export function targetCurrent(target: Pick<Row, "key" | "revision">, facts: Row[]) {
  return facts.some(
    (f) =>
      f.key === target.key &&
      f.revision === target.revision &&
      f.status === "active" &&
      !f.blocked.length,
  );
}
