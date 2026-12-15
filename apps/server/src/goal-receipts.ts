import type { ActionProposal } from "../../../packages/domain/src/index.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { remember, snapshot, usable } from "./personal.ts";

export async function bindGoal(db: Store, owner: string, goal: { key: string; revision: number }) {
  const current = await snapshot(db, owner);
  const fact = current.facts.find((f) => f.key === goal.key && f.revision === goal.revision);
  if (fact?.layer !== "goal" || !usable(fact))
    throw new AppError("跟进已变更，请刷新并重新选择。", 409);
  return {
    stamp: current.stamp,
    goal: { key: fact.key, revision: fact.revision, value: fact.value },
  };
}

// The persisted successful send is the outbox. Never repeat it to repair the local projection.
export async function settleGoal(db: Store, owner: string, action: ActionProposal) {
  const goal = action.fulfillment;
  if (
    !goal ||
    action.kind !== "email.send" ||
    action.status !== "succeeded" ||
    action.personal?.agentId !== "default" ||
    action.settlement
  )
    return;
  const state = await snapshot(db, owner);
  const current = state.facts.find((f) => f.key === goal.key);
  const evidence = "action:" + action.id;
  const receipt = action.result?.match(
    /^(Gmail sent message|Saved to local sent mail) · ([a-zA-Z0-9_-]+)$/,
  );
  let settlement: "completed" | "review" = "review";
  if (current?.status === "done" && current.evidence === evidence) settlement = "completed";
  else if (
    receipt &&
    current?.revision === goal.revision &&
    current.layer === "goal" &&
    usable(current)
  ) {
    await remember(db, owner, {
      expected: state.revision,
      key: current.key,
      value: current.value,
      layer: "goal",
      status: "done",
      source: receipt[1] === "Gmail sent message" ? "Gmail 发送回执" : "本地演示发送回执",
      evidence,
      until: current.until,
    });
    settlement = "completed";
  }
  await db.compareAndSwap(
    owner,
    "actions",
    action.id,
    { status: "succeeded", hash: action.hash },
    { settlement },
  );
  return settlement;
}
export async function repairReceipts(db: Store) {
  const pending = await db.query<{ owner: string; data: ActionProposal }>(
    `SELECT owner,data FROM records WHERE kind='actions' AND data->>'status'='succeeded' AND data ? 'fulfillment' AND NOT data ? 'settlement' ORDER BY updated_at LIMIT 100`,
  );
  for (const row of pending.rows) await settleGoal(db, row.owner, row.data);
}
