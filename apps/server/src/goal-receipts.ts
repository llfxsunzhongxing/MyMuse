import type { ActionProposal } from "../../../packages/domain/src/index.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { type AppendLocalFact, coordinateBackgroundMemory, snapshot, usable } from "./personal.ts";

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
  // A human edit is deliberately not serialized behind other background
  // jobs. Refresh once on a version race without repeating the external call.
  for (let attempt = 0; ; attempt++) {
    try {
      return await coordinateBackgroundMemory(db, owner, "default", (tx, append) =>
        applyReceipt(tx, owner, action, append, db.isPostgres),
      );
    } catch (error) {
      if (attempt !== 0 || !(error instanceof AppError) || error.status !== 409) throw error;
    }
  }
}

async function applyReceipt(
  db: Store,
  owner: string,
  requested: ActionProposal,
  append: AppendLocalFact,
  locked: boolean,
) {
  const action = locked
    ? (
        await db.query<{ data: ActionProposal }>(
          "SELECT data FROM records WHERE owner=$1 AND kind='actions' AND id=$2 FOR UPDATE",
          [owner, requested.id],
        )
      ).rows[0]?.data
    : await db.get<ActionProposal>(owner, "actions", requested.id);
  const goal = action?.fulfillment;
  if (
    !action ||
    action.id !== requested.id ||
    action.hash !== requested.hash ||
    action.status !== "succeeded" ||
    action.kind !== "email.send" ||
    action.personal?.agentId !== "default" ||
    !goal ||
    goal.key !== requested.fulfillment?.key ||
    goal.revision !== requested.fulfillment?.revision
  )
    return;
  if (action.settlement) return action.settlement;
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
    await append({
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
  const saved = await db.compareAndSwap<ActionProposal>(
    owner,
    "actions",
    action.id,
    { status: "succeeded", hash: action.hash, fulfillment: goal },
    { settlement },
  );
  if (locked && !saved) throw new AppError("发送回执状态已变化。", 409);
  return saved?.settlement;
}
export async function repairReceipts(db: Store) {
  const pending = await db.query<{ owner: string; data: ActionProposal }>(
    `SELECT owner,data FROM records WHERE kind='actions' AND data->>'status'='succeeded' AND data->>'kind'='email.send'
      AND data->'personal'->>'agentId'='default' AND jsonb_typeof(data->'fulfillment')='object'
      AND NOT data ? 'settlement' ORDER BY updated_at,id LIMIT 100`,
  );
  // A busy scope must not discard the rest of the batch. The rows that
  // failed remain pending for the next maintenance pass.
  let failure: unknown;
  for (const row of pending.rows) {
    try {
      await settleGoal(db, row.owner, row.data);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
