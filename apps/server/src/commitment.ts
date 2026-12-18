import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Goal, GoalSlot } from "../../../packages/domain/src/agent.ts";
import { pendingSlots } from "../../../packages/domain/src/goal-conflicts.ts";
import { planSlots, readBusy, reserveCommitments } from "./engine/goal-availability.ts";
import { today } from "./engine/goal-review.ts";
import type { AgentService } from "./engine/service.ts";
import { AppError } from "./errors.ts";
import { remember, snapshot, usable } from "./personal.ts";
import { reviewSent } from "./sent-insights.ts";

const key = z.string().regex(/^承诺:[a-f0-9]{24}$/);
const request = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("reschedule"),
      key,
      revision: z.int().positive(),
      through: z.iso.date(),
      confirm: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("plan"),
      key,
      through: z.iso.date(),
      confirm: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("manual"),
      value: z.string().trim().min(2).max(600),
      requestId: z.uuid(),
      through: z.iso.date(),
      confirm: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("done"),
      key,
      revision: z.int().positive(),
      confirm: z.literal(true),
    })
    .strict(),
]);
type Result =
  | {
      version: string;
      slot: GoalSlot;
      value: string;
      revision?: never;
      replayed?: never;
      done?: never;
    }
  | {
      key: string;
      revision: number;
      slot: GoalSlot;
      version?: never;
      replayed?: never;
      done?: never;
    }
  | { revision: number; done: boolean; replayed: boolean; slot?: never; version?: never };
export async function commitment(
  agent: AgentService,
  owner: string,
  raw: unknown,
): Promise<Result> {
  const input = request.parse(raw);
  const stale = () => new AppError("承诺、授权或日历已变化，请重新预览。", 409);
  const state = await snapshot(agent.db, owner);
  if (input.action === "done") {
    const current = (s: typeof state) =>
      s.facts.find((f) => f.key === input.key && f.layer === "goal");
    const replay = (f: ReturnType<typeof current>) =>
      f?.status === "done" && (f.completedFrom === input.revision || f.revision === input.revision)
        ? { revision: f.revision, done: true, replayed: true }
        : undefined;
    const f = current(state);
    const previous = replay(f);
    if (previous) return previous;
    if (!f || f.revision !== input.revision || !usable(f)) throw stale();
    try {
      const result = await remember(
        agent.db,
        owner,
        {
          key: f.key,
          value: f.value,
          layer: "goal",
          status: "done",
          source: f.source,
          evidence: f.evidence,
          expected: state.revision,
        },
        undefined,
        f.revision,
      );
      return { revision: result.revision, done: true, replayed: false };
    } catch (error) {
      if (error instanceof AppError && error.status === 409) {
        const winner = replay(current(await snapshot(agent.db, owner)));
        if (winner) return winner;
      }
      throw error;
    }
  }
  const now = Date.now(),
    from = today(now);
  if (input.through < from) throw stale();
  if (!agent.platform) throw stale();
  const review =
    input.action === "plan"
      ? await reviewSent(agent.db, agent.workspace, agent.platform, owner, randomUUID())
      : undefined;
  const prior =
    input.action === "reschedule"
      ? state.facts.find(
          (f) =>
            f.key === input.key &&
            f.revision === input.revision &&
            f.layer === "goal" &&
            usable(f) &&
            f.due,
        )
      : undefined;
  if (input.action === "reschedule" && !prior) throw stale();
  const draft = prior
    ? {
        key: prior.key,
        value: prior.value,
        layer: "goal" as const,
        source: prior.source,
        evidence: prior.evidence,
        nextStep: prior.nextStep,
        depends: prior.depends.map((d) => d.key),
        until: prior.until,
        suspends: prior.suspends,
        dates: [] as string[],
      }
    : input.action === "manual"
      ? {
          key:
            "承诺:" +
            createHash("sha256")
              .update("manual:" + input.requestId)
              .digest("hex")
              .slice(0, 24),
          value: input.value,
          source: "本人手动录入",
          layer: "goal" as const,
          dates: [] as string[],
        }
      : review?.candidates.find((c) => c.key === input.key && c.layer === "goal");
  if (
    input.action === "manual" &&
    draft &&
    (
      await agent.db.query(
        "SELECT 1 FROM personal_events WHERE owner=$1 AND agent_id='default' AND fact_key=$2 LIMIT 1",
        [owner, draft.key],
      )
    ).rows.length
  )
    throw stale();
  if (
    !draft ||
    (review && state.revision !== review.revision) ||
    state.isRetired(draft.value) ||
    state.isSuspended(draft.value) ||
    state.isSuspended(prior?.nextStep ?? "") ||
    state.isRetired(prior?.nextStep ?? "")
  )
    throw stale();
  const { busy, connectionId } = await readBusy(agent, owner, from, input.through);
  for (const goal of await agent.db.list<Goal>(owner, "goals")) {
    for (const slot of pendingSlots(goal)) busy.push({ ...slot, allDay: false });
  }
  reserveCommitments(busy, state);
  const [slot] = planSlots(from, input.through, [draft.key], 30, busy, now);
  if (prior?.until && Date.parse(slot.end) > Date.parse(prior.until)) throw stale();
  const version = createHash("sha256")
    .update(JSON.stringify([owner, connectionId, state.stamp, draft, slot, input.through]))
    .digest("hex");
  if (!input.confirm) return { version, slot, value: draft.value };
  if (version !== input.confirm || Date.parse(slot.start) <= Date.now()) throw stale();
  const { dates, ...fact } = draft;
  const saved = await remember(agent.db, owner, {
    ...fact,
    due: slot.start,
    expected: state.revision,
  });
  return { key: saved.key, revision: saved.revision, slot };
}
