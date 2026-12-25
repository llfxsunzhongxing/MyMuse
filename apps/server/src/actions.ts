import { createHash, randomUUID } from "node:crypto";
import {
  type ActionProposal,
  type CalendarEvent,
  type ProposalInput,
  proposalSchema,
} from "../../../packages/domain/src/index.ts";
import { checkDestination } from "./address-policy.ts";
import { calendarPolicy } from "./calendar-policy.ts";
import type { Store } from "./db.ts";
import { checkDisclosure } from "./disclosure-policy.ts";
import { scheduleStamp } from "./engine/goal-review.ts";
import { AppError } from "./errors.ts";
import { bindGoal, settleGoal } from "./goal-receipts.ts";
import { backgroundFailure } from "./log.ts";
import { snapshot } from "./personal.ts";
import { pgEnabled, readyForTask } from "./pg-memory.ts";
import { checkPresence } from "./presence-policy.ts";
import { checkRequirement } from "./requirement-policy.ts";
import { checkSuspension } from "./suspension-policy.ts";

interface Options {
  execute: (
    owner: string,
    input: ProposalInput,
    connectionId?: string,
    targetVersion?: string,
    beforeWrite?: () => Promise<void>,
  ) => Promise<string>;
  prepare?: (
    owner: string,
    input: ProposalInput,
    connectionId?: string,
  ) => Promise<{
    input: ProposalInput;
    target?: CalendarEvent;
    targetVersion?: string;
  }>;
  connected: (owner: string) => Promise<boolean>;
  connection?: (owner: string) => Promise<{ id: string; account: string } | null>;
  now?: () => number;
}
export class ActionService {
  private readonly now: () => number;
  constructor(
    private readonly db: Store,
    private readonly options: Options,
  ) {
    this.now = options.now ?? Date.now;
  }
  async propose(
    owner: string,
    raw: unknown,
    idempotencyKey?: string,
    taskId?: string,
    leaseId?: string,
    agentId = "default",
    plannedStamp?: string,
    goal?: { key: string; revision: number },
  ): Promise<ActionProposal> {
    const id =
      idempotencyKey === undefined
        ? randomUUID()
        : createHash("sha256").update(idempotencyKey).digest("hex");
    // Keep the original id across handoffs. A different task or agent must
    // neither receive the first proposal nor produce a second side effect.
    const replay = (prior: ActionProposal) => {
      if ((prior.personal?.agentId ?? "default") !== agentId || prior.taskId !== taskId)
        throw new AppError("动作已关联其他任务或执行身份，请核对原审批。", 409);
      return prior;
    };
    if (idempotencyKey !== undefined) {
      const existing = await this.db.get<ActionProposal>(owner, "actions", id);
      if (existing) return replay(existing);
    }
    const parsed = proposalSchema.parse(raw);
    if (goal && (agentId !== "default" || taskId || parsed.kind !== "email.send"))
      throw new AppError("仅手动发送的邮件可以关联跟进。", 400);
    const binding = goal ? await bindGoal(this.db, owner, goal) : undefined;
    const planned = taskId ? await snapshot(this.db, owner, agentId) : undefined;
    if (planned) {
      checkDestination(parsed, planned.isRetired);
      checkSuspension(parsed, planned.isSuspended);
      checkDisclosure(parsed, planned.facts);
      checkPresence(parsed, planned.facts, planned.at);
      checkRequirement(parsed, planned.facts);
    }
    const linked = taskId
      ? await this.db.get<{ goalId?: string; milestoneId?: string }>(owner, "tasks", taskId)
      : null;
    const personal = {
      agentId,
      scheduleStamp: await scheduleStamp(this.db, owner, linked, this.now()),
      stamp:
        binding?.stamp ??
        plannedStamp ??
        planned?.stamp ??
        (await snapshot(this.db, owner, agentId)).stamp,
    };
    const connection = await this.options.connection?.(owner);
    const localCalendarCreate = parsed.kind === "calendar.create" && !connection;
    if (this.options.connection && !connection && !localCalendarCreate)
      throw new AppError("请先连接 Google，再准备外部动作。", 409);
    const prepared = await this.options.prepare?.(owner, parsed, connection?.id);
    const input = proposalSchema.parse(prepared?.input ?? parsed);
    if (planned && prepared) {
      checkDisclosure(input, planned.facts);
      checkPresence(input, planned.facts, planned.at);
      checkRequirement(input, planned.facts);
    }
    const title =
      input.kind === "email.send"
        ? `发送“${input.data.subject}”`
        : input.kind === "calendar.delete"
          ? `删除“${input.data.title}”`
          : `${input.kind === "calendar.create" ? "创建" : "更新"}“${input.data.title}”`;
    const createdAt = new Date(this.now()).toISOString();
    const proposal: ActionProposal = {
      id,
      taskId,
      title,
      personal,
      fulfillment: binding?.goal,
      kind: input.kind,
      data: input.data,
      account: connection?.account,
      connectionId: connection?.id,
      target: prepared?.target,
      targetVersion: prepared?.targetVersion,
      status: "awaiting_review",
      hash: createHash("sha256")
        .update(
          JSON.stringify({
            input,
            personal,
            fulfillment: binding?.goal,
            connection,
            target: prepared?.target,
            targetVersion: prepared?.targetVersion,
          }),
        )
        .digest("hex"),
      createdAt,
      expiresAt: new Date(this.now() + 30 * 60 * 1000).toISOString(),
    };
    // Hold the task row through approval creation. A pause or assignment change
    // can only precede both operations or follow both operations.
    const saved =
      taskId && leaseId
        ? (
            await this.db.query<{ data: ActionProposal }>(
              `WITH running AS (
            SELECT owner FROM records
            WHERE owner=$1 AND kind='tasks' AND id=$3
              AND data->>'status'='running' AND data->>'leaseId'=$4
              AND coalesce(data->>'agentId','default')=$6
              AND (data->>'leaseUntil')::timestamptz > now()
            FOR UPDATE
          )
          INSERT INTO records(owner,kind,id,data)
          SELECT owner,'actions',$2,$5::jsonb FROM running
          ON CONFLICT DO NOTHING RETURNING data`,
              [owner, id, taskId, leaseId, JSON.stringify(proposal), agentId],
            )
          ).rows[0]?.data
        : idempotencyKey === undefined
          ? await this.db.put(owner, "actions", proposal)
          : await this.db.insertIfAbsent(owner, "actions", proposal);
    if (!saved) {
      const existing = await this.db.get<ActionProposal>(owner, "actions", id);
      if (!existing) throw new AppError("任务执行已变化，无法准备外部动作。", 409);
      return replay(existing);
    }
    await this.record(owner, saved, "等待你的审批");
    return saved;
  }
  async decide(
    owner: string,
    id: string,
    hash: string,
    decision: "approve" | "deny",
  ): Promise<ActionProposal> {
    const proposal = await this.db.get<ActionProposal>(owner, "actions", id);
    if (!proposal) throw new AppError("未找到该动作。", 404);
    if (proposal.hash !== hash) throw new AppError("该动作已发生变化，请打开最新审批记录。", 409);
    if (proposal.status !== "awaiting_review") return proposal;
    if (decision === "approve" && proposal.taskId) {
      const task = await this.db.get<{ status: string }>(owner, "tasks", proposal.taskId);
      if (!task || !["running", "waiting_approval"].includes(task.status))
        throw new AppError("请先恢复任务再批准此动作。已取消任务不能执行。", 409);
    }
    if (Date.parse(proposal.expiresAt) <= this.now()) {
      const expired = await this.db.compareAndSwap<ActionProposal>(
        owner,
        "actions",
        id,
        { status: "awaiting_review", hash, expiresAt: proposal.expiresAt },
        { status: "expired" },
      );
      if (!expired) {
        const current = await this.db.get<ActionProposal>(owner, "actions", id);
        if (!current) throw new AppError("未找到该动作。", 404);
        return current;
      }
      throw new AppError("审批已过期，请重新创建动作。", 409);
    }
    const localCalendarCreate =
      proposal.kind === "calendar.create" &&
      proposal.connectionId === undefined &&
      Boolean(this.options.connection);
    if (decision === "approve" && !localCalendarCreate && !(await this.options.connected(owner)))
      throw new AppError("Google 连接已断开，请重新连接后再批准。", 409);
    if (decision === "approve" && this.options.connection && !localCalendarCreate) {
      const connection = await this.options.connection(owner);
      if (
        !connection ||
        connection.id !== proposal.connectionId ||
        connection.account !== proposal.account
      )
        throw new AppError("Google 账号或连接已变化，请为当前账号重新准备动作。", 409);
    }
    const claimed = await this.db
      .claim<ActionProposal>(
        owner,
        id,
        decision === "deny" ? "denied" : "executing",
        new Date(this.now()).toISOString(),
      )
      .catch((err) => {
        if (err?.code === "23505" && err.constraint === "actions_one_goal_delivery")
          throw new AppError("此跟进已有发送记录或正在发送，请先核对回执。", 409);
        throw err;
      });
    if (!claimed) {
      const current = await this.db.get<ActionProposal>(owner, "actions", id);
      if (!current) throw new AppError("未找到该动作。", 404);
      return current;
    }
    await this.record(
      owner,
      claimed,
      decision === "deny" ? "已拒绝，未做任何修改" : "已批准，开始执行",
    );
    if (decision === "deny") return claimed;
    if (claimed.taskId) {
      const task = await this.db.get<{ status: string }>(owner, "tasks", claimed.taskId);
      if (!task || !["running", "waiting_approval"].includes(task.status)) {
        await this.db.compareAndSwap<ActionProposal>(
          owner,
          "actions",
          id,
          { status: "executing" },
          { status: "awaiting_review" },
        );
        throw new AppError("请先恢复任务再批准此动作。已取消任务不能执行。", 409);
      }
    }
    let finished: ActionProposal;
    try {
      const input = proposalSchema.parse({ kind: claimed.kind, data: claimed.data });
      const beforeWrite = async () => {
        const assignment = claimed.taskId
          ? await this.db.get<{
              agentId?: string;
              status: string;
              goalId?: string;
              milestoneId?: string;
            }>(owner, "tasks", claimed.taskId)
          : null;
        if (
          claimed.taskId &&
          (!assignment || !["running", "waiting_approval"].includes(assignment.status))
        )
          throw new AppError("任务已暂停或终止，原审批不能执行。", 409);
        const agentId = assignment?.agentId ?? "default";
        const current = await snapshot(this.db, owner, agentId);
        if (
          claimed.personal
            ? claimed.personal.agentId !== agentId || current.stamp !== claimed.personal.stamp
            : current.revision > 0
        )
          throw new AppError("个人状态已变化，原审批已失效。请按最新信息重新准备并确认。", 409);
        if (claimed.taskId) {
          if (pgEnabled() && !(await readyForTask(this.db, owner, agentId)))
            throw new AppError("记忆索引尚未就绪，请稍后重新确认", 409);
          checkDestination(input, current.isRetired);
          checkSuspension(input, current.isSuspended);
          checkDisclosure(input, current.facts);
          checkPresence(input, current.facts, current.at);
          checkRequirement(input, current.facts);
          if (
            (await scheduleStamp(this.db, owner, assignment, this.now())) !==
            claimed.personal?.scheduleStamp
          )
            throw new AppError("目标进度或期限已变化，请重新准备审批。", 409);
        }
        if (input.kind === "calendar.update" || input.kind === "calendar.delete") {
          const target = claimed.target ??
            (await this.db.get<CalendarEvent>(owner, "events", input.data.eventId)) ?? {
              id: input.data.eventId,
              title: input.data.title,
            };
          const policy = calendarPolicy(current.facts, target);
          if (policy && policy.decision !== "suggest_reschedule")
            throw new AppError("会议固定或约束待确认。请先核对个人状态中的会议规则。", 409);
        }
      };
      await beforeWrite();
      const result = await this.options.execute(
        owner,
        input,
        claimed.connectionId,
        claimed.targetVersion,
        beforeWrite,
      );
      finished = { ...claimed, status: "succeeded", result };
    } catch (error) {
      const unknown =
        error instanceof Error &&
        (("outcomeUnknown" in error && error.outcomeUnknown === true) ||
          ("code" in error && error.code === "outcome_unknown"));
      finished = {
        ...claimed,
        status: unknown ? "outcome_unknown" : "failed",
        error: error instanceof Error ? error.message : "执行失败",
      };
    }
    await this.db.put(owner, "actions", finished);
    if (finished.fulfillment && finished.status === "succeeded") {
      try {
        finished.settlement = await settleGoal(this.db, owner, finished);
      } catch (error) {
        backgroundFailure("reconcile goal receipt", error);
      }
    }
    await this.record(owner, finished, finished.result ?? finished.error ?? finished.status);
    return finished;
  }
  private async record(owner: string, action: ActionProposal, detail: string) {
    await this.db.put(owner, "activity", {
      id: randomUUID(),
      actionId: action.id,
      title: action.title,
      detail,
      date: new Date(this.now()).toISOString(),
      status: action.status,
    });
  }
}
