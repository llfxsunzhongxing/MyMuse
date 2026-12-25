import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type AgentArtifact,
  type AgentIdentity,
  type AgentNotification,
  type AgentTask,
  type AgentWorkspace,
  createTaskSchema,
  type Evidence,
  type Goal,
  goalInputSchema,
  type Idea,
  type Monitor,
  monitorInputSchema,
  type RunEvent,
  type TaskHandoffRequest,
} from "../../../../packages/domain/src/agent.ts";
import type {
  ActionProposal,
  Artifact,
  BrowserSession,
  Mail,
  ProposalInput,
} from "../../../../packages/domain/src/index.ts";
import type { ActionService } from "../actions.ts";
import type { BrowserService } from "../browser.ts";
import { ComputerService } from "../computer.ts";
import type { Config } from "../config.ts";
import { recordDailySweep } from "../daily-sweep.ts";
import type { Store } from "../db.ts";
import { AppError } from "../errors.ts";
import type { Files } from "../files.ts";
import { followGoals, visibleNotifications } from "../followup.ts";
import { repairReceipts } from "../goal-receipts.ts";
import { backgroundFailure } from "../log.ts";
import { personalProjection, SnapshotLimitError, snapshot } from "../personal.ts";
import type { PlatformService } from "../platform.ts";
import { deliverPush } from "../push.ts";
import { SearchService } from "../search.ts";
import { internalJson, runtimeSpiffeId } from "../service-client.ts";
import type { WorkspaceService } from "../workspace.ts";
import { needsBoundedRead } from "./bounded-read.ts";
import { clipText, type historyInput, historyPage } from "./context.ts";
import { classifyExternalText, requireAutonomousEgress } from "./external-content.ts";
import { analyzeSpending } from "./finance.ts";
import { heldByMemory } from "./goal-availability.ts";
import { loadGoal, reviewGoal, scheduleFor, today } from "./goal-review.ts";
import { executeModelTask, taskAnswers } from "./model.ts";
import {
  countPageDiff,
  describePageDiff,
  diffPage,
  pageLines,
  withoutRelativeTimes,
} from "./page-diff.ts";
import { LostLeaseError, type TaskContext, TaskWorker } from "./worker.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** A change watch's last saved page: its hash, relative-time-free fingerprint and lines. */
type MonitorPage = { id: string; hash?: string; timelessHash?: string; lines: string[] };
const date = () => new Date().toISOString();
const terminal = new Set(["succeeded", "failed", "cancelled"]);
const handoffStatuses = new Set(["queued", "paused", "waiting_input"]);
const isDelegated = (task: AgentTask) => task.kind === "agent" || task.kind === "plan";
const withAssignment = (task: AgentTask) => ({
  ...task,
  agentId: task.agentId ?? "default",
  assignmentVersion: task.assignmentVersion ?? 0,
});
const handoffState = z.object({
  lastProcessed: z.string(),
  filesChanged: z.array(z.string()),
  unfinished: z.array(z.string()),
  openConclusions: z.array(z.string()),
});
const statusText = (status: string) =>
  ({
    queued: "排队中",
    running: "运行中",
    scheduled: "已计划",
    waiting_input: "等待输入",
    waiting_approval: "等待审批",
    paused: "已暂停",
    succeeded: "已完成",
    failed: "失败",
    cancelled: "已取消",
    retry: "重试中",
  })[status] || status;
export class AgentService {
  readonly worker: TaskWorker;
  readonly search: SearchService;
  private maintenance?: ReturnType<typeof setInterval>;
  private refreshing = false;
  constructor(
    readonly db: Store,
    readonly config: Config,
    readonly workspace: WorkspaceService,
    readonly files: Files,
    readonly actions: ActionService,
    readonly browser: BrowserService,
    readonly computer: ComputerService = new ComputerService(db, config),
    readonly platform?: PlatformService,
  ) {
    this.search = new SearchService(db);
    this.worker = new TaskWorker(db, (owner, task, context) => this.execute(owner, task, context), {
      settled: (owner, task) => this.publishOutcome(owner, task),
    });
  }
  start() {
    this.worker.start();
    // Maintenance is independent of the HTTP response and reconciles durable records.
    void this.maintain().catch((error) => backgroundFailure("initial maintenance", error));
    this.maintenance = setInterval(() => {
      void this.maintain().catch((error) => backgroundFailure("maintenance", error));
    }, 60000);
  }
  async stop() {
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = undefined;
    await this.worker.stop();
    while (this.refreshing) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.platform?.flushAuditBatches().catch(() => {});
  }
  private async maintain() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      await repairReceipts(this.db).catch((error) =>
        backgroundFailure("repair goal receipts", error),
      );
      let swept = true;
      await followGoals(this.db).catch((error) => {
        swept = false;
        backgroundFailure("goal reminders", error);
      });
      await deliverPush(this.db, this.config.encryptionKey).catch((error) => {
        swept = false;
        backgroundFailure("mobile push", error);
      });
      if (
        swept &&
        process.env.MYMUSE_DAILY_CHECKS === "true" &&
        process.env.MYMUSE_PUSH === "true" &&
        this.config.encryptionKey
      ) {
        await recordDailySweep(this.db).catch((error) => backgroundFailure("daily sweep", error));
      }
      // Recover publications if the process exited after committing an outcome.
      for (const { owner, value } of await this.db.scan<AgentTask>("tasks"))
        await this.publishOutcome(owner, value);
      for (const { owner, value } of await this.db.scan<Monitor>("monitors"))
        await this.activateMonitor(owner, value);
      for (const { owner, value } of await this.db.scan<Idea>("ideas"))
        if (
          value.status === "accepted" &&
          value.taskId &&
          !(await this.db.get(owner, "tasks", value.taskId))
        )
          await this.decideIdea(owner, value.id, "accept").catch(async (error) => {
            backgroundFailure("recover accepted idea", error);
            await this.notify(
              owner,
              "已接受的想法需要处理",
              "请腾出任务名额后重新打开该想法。",
              undefined,
              `idea-recovery:${value.id}`,
            );
          });
      for (const { owner, value } of await this.db.scan<{ id: string; lastIdeasAt?: string }>(
        "agent-settings",
      )) {
        if (value.id !== "identity") continue;
        if (!value.lastIdeasAt || Date.now() - Date.parse(value.lastIdeasAt) > 15 * 60000)
          await this.refreshIdeas(owner).catch(async () => {
            await this.notify(
              owner,
              "来源刷新需要处理",
              "请重新连接来源或刷新建议以查看错误。",
              undefined,
              `source-error:${Math.floor(Date.now() / 3600000)}`,
            );
          });
      }
    } finally {
      this.refreshing = false;
    }
  }
  async ensure(owner: string) {
    await this.db.insertIfAbsent(owner, "agent-settings", {
      id: "identity",
      name: "MyMuse",
      tone: "warm",
    });
  }
  async snapshot(owner: string): Promise<AgentWorkspace> {
    await this.ensure(owner);
    const [tasks, goals, monitors, ideas, artifacts, notifications, identity] = await Promise.all([
      this.db.list<AgentTask>(owner, "tasks"),
      this.db.list<Goal>(owner, "goals"),
      this.db.list<Monitor>(owner, "monitors"),
      this.db.list<Idea>(owner, "ideas"),
      this.db.list<AgentArtifact>(owner, "agent-artifacts"),
      visibleNotifications(this.db, owner),
      this.db.get<AgentIdentity>(owner, "agent-settings", "identity"),
    ]);
    const heartbeat = await this.db.get<{ lastTickAt: string }>("system", "worker-status", "tasks");
    return {
      tasks: tasks.map(withAssignment),
      goals: goals.map((g) => (g.schedule ? { ...g, review: reviewGoal(g) } : g)),
      monitors,
      ideas,
      memories: [],
      artifacts,
      notifications,
      identity: identity ?? { name: "MyMuse", tone: "warm" },
      worker: {
        running:
          this.worker.running ||
          Boolean(heartbeat && Date.now() - Date.parse(heartbeat.lastTickAt) < 15000),
        lastTickAt: heartbeat?.lastTickAt ?? this.worker.lastTickAt,
      },
    };
  }

  async snapshotForThread(owner: string, threadId: string): Promise<AgentWorkspace> {
    const workspace = await this.snapshot(owner);
    const thread = await this.db.query<{ is_main: boolean }>(
      `SELECT is_main FROM conversation_threads
       WHERE owner=$1 AND agent_id='default' AND id=$2`,
      [owner, threadId],
    );
    if (!thread.rows[0]) throw new AppError("未找到该会话。", 404);
    const isMain = thread.rows[0].is_main;
    return {
      ...workspace,
      tasks: workspace.tasks.filter(
        (task) => task.originThreadId === threadId || (isMain && task.originThreadId === undefined),
      ),
      memories: [],
    };
  }

  async threadContext(owner: string, threadId: string) {
    const thread = await this.db.query<{ archived: boolean }>(
      `SELECT archived FROM conversation_threads
       WHERE owner=$1 AND agent_id='default' AND id=$2`,
      [owner, threadId],
    );
    if (!thread.rows[0]) throw new AppError("未找到该会话。", 404);
    if (thread.rows[0].archived) throw new AppError("归档会话不能继续运行。", 409);
    if (!this.platform)
      return {
        memories: [],
        handoff: {
          lastProcessed: "",
          filesChanged: [],
          unfinished: [],
          openConclusions: [],
          updatedAt: new Date(0).toISOString(),
        },
      };
    return this.platform.threadContext(owner, "default", threadId);
  }

  async contextForRun(owner: string, rawThreadId: string) {
    const parsed = z.uuid().safeParse(rawThreadId);
    const row = parsed.success
      ? (
          await this.db.query<{ archived: boolean; is_main: boolean }>(
            `SELECT archived,is_main FROM conversation_threads
       WHERE owner=$1 AND agent_id='default' AND id=$2`,
            [owner, parsed.data],
          )
        ).rows[0]
      : undefined;
    if (row?.archived) throw new AppError("归档会话不能继续运行。", 409);
    if (await needsBoundedRead(this.db, owner, "default")) throw new SnapshotLimitError();
    if (!parsed.success || !row)
      return { threadId: undefined, isMain: false, context: await this.sharedContext(owner) };
    return {
      threadId: parsed.data,
      isMain: row.is_main,
      context: this.platform
        ? await this.platform.threadContext(owner, "default", parsed.data)
        : await this.sharedContext(owner),
    };
  }

  async sharedContext(owner: string, agentId = "default") {
    if (!this.platform)
      return {
        memories: [],
        handoff: {
          lastProcessed: "",
          filesChanged: [],
          unfinished: [],
          openConclusions: [],
          updatedAt: new Date(0).toISOString(),
        },
      };
    const memories = await this.platform.listMemories(owner, agentId, { scope: "shared" });
    const { entries, isRetired } = await personalProjection(this.db, owner, agentId);
    return {
      searchScope: { db: this.db, owner, agentId },
      isRetired,
      memories: [...entries, ...memories.filter((memory) => memory.status !== "stale")],
      handoff: {
        lastProcessed: "",
        filesChanged: [],
        unfinished: [],
        openConclusions: [],
        updatedAt: new Date(0).toISOString(),
      },
    };
  }

  async readHistory(
    owner: string,
    threadId: string | undefined,
    { kind, id, offset }: z.output<typeof historyInput>,
  ) {
    if (!threadId) throw new AppError("当前任务没有对应的会话历史。", 404);
    const history =
      kind === "memory"
        ? z.uuid().safeParse(id).success
          ? await this.db.query<{ text: string; source: string; status: string }>(
              `SELECT memory.text,memory.source,memory.status FROM thread_memories memory
               JOIN conversation_threads thread ON thread.owner=memory.owner
                 AND thread.agent_id=memory.agent_id AND thread.id=memory.thread_id
               WHERE memory.owner=$1 AND memory.agent_id='default' AND memory.thread_id=$2
                 AND memory.id=$3 AND memory.scope='thread' AND memory.layer='history'
                 AND memory.status<>'stale' AND thread.archived=false`,
              [owner, threadId, id],
            )
          : undefined
        : await this.db.query<{ text: string; source: string; status: string }>(
            `SELECT message->>'content' AS text,'会话原文' AS source,'observed' AS status
             FROM conversation_snapshots snapshot
             JOIN conversation_threads thread ON thread.owner=snapshot.owner
               AND thread.agent_id=snapshot.agent_id AND thread.id=snapshot.thread_id
             CROSS JOIN LATERAL jsonb_array_elements(snapshot.messages) AS entry(message)
             WHERE snapshot.owner=$1 AND snapshot.agent_id='default' AND snapshot.thread_id=$2
               AND message->>'id'=$3 AND message->>'role' IN ('user','assistant')
               AND jsonb_typeof(message->'content')='string' AND thread.archived=false
             LIMIT 1`,
            [owner, threadId, id],
          );
    const row = history?.rows[0];
    if (!row) throw new AppError("当前会话没有这条历史记录。", 404);
    return { id, kind, source: row.source, status: row.status, ...historyPage(row.text, offset) };
  }

  async findHistory(owner: string, threadId: string | undefined, query: string) {
    if (!threadId) throw new AppError("当前任务没有对应的会话历史。", 404);
    const result = await this.db.query<{
      id: string;
      kind: "memory" | "message";
      source: string;
      status: string;
      preview: string;
    }>(
      `WITH current_thread AS (
         SELECT owner,agent_id,id FROM conversation_threads
         WHERE owner=$1 AND agent_id='default' AND id=$2 AND archived=false
       ), sources AS (
         SELECT memory.id::text AS id,'memory' AS kind,memory.source,memory.status,memory.text,
                memory.updated_at,0::bigint AS ordinal
         FROM current_thread thread
         JOIN thread_memories memory ON memory.owner=thread.owner
           AND memory.agent_id=thread.agent_id AND memory.thread_id=thread.id
         WHERE memory.scope='thread' AND memory.layer='history' AND memory.status<>'stale'
         UNION ALL
         SELECT message->>'id','message','会话原文','observed',message->>'content',
                snapshot.updated_at,ordinal
         FROM current_thread thread
         JOIN conversation_snapshots snapshot ON snapshot.owner=thread.owner
           AND snapshot.agent_id=thread.agent_id AND snapshot.thread_id=thread.id
         CROSS JOIN LATERAL jsonb_array_elements(snapshot.messages) WITH ORDINALITY AS entry(message,ordinal)
         WHERE message->>'role' IN ('user','assistant') AND jsonb_typeof(message->'content')='string'
       ), matches AS (
         SELECT *,strpos(lower(text),lower($3)) AS position FROM sources
       )
       SELECT id,kind,left(source,160) AS source,status,
              substring(text FROM greatest(1,position-40) FOR 160) AS preview
       FROM matches WHERE position>0
       ORDER BY updated_at DESC,ordinal DESC,id LIMIT 8`,
      [owner, threadId, query],
    );
    return result.rows;
  }

  async remember(
    owner: string,
    threadId: string | undefined,
    text: string,
    scope: "shared" | "thread" = "thread",
  ) {
    if (!this.platform) throw new AppError("记忆服务暂不可用。", 503);
    const effectiveScope = threadId ? scope : "shared";
    return this.platform.addMemory(
      owner,
      {
        agentId: "default",
        scope: effectiveScope,
        threadId: effectiveScope === "thread" ? threadId : undefined,
        layer: effectiveScope === "shared" ? "background" : "task",
        text,
        source: "用户在对话中确认",
        status: "observed",
      },
      randomUUID(),
    );
  }
  async getTask(owner: string, id: string) {
    const task = await this.db.get<AgentTask>(owner, "tasks", id);
    if (!task) throw new AppError("未找到任务。", 404);
    return withAssignment(task);
  }
  async detail(owner: string, id: string) {
    const task = await this.getTask(owner, id);
    // Scoped by the ids the task already names, so a long-lived workspace does not read
    // every file, browser, event and artifact it has ever stored to show one task.
    const browserIds = [task.state.browserId, task.state.sessionId].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const [files, browsers, events, artifacts] = await Promise.all([
      this.db.listByIds<Artifact>(owner, "files", task.artifactIds ?? []),
      this.db.listByIds<BrowserSession>(owner, "browsers", browserIds),
      this.db.listByTaskId<RunEvent>(owner, "run-events", id),
      this.db.listByTaskId<AgentArtifact>(owner, "agent-artifacts", id),
    ]);
    return {
      task,
      files: files.map((file) => this.files.signed(owner, file)),
      browsers: browsers.map((browser) => this.browser.decorate(owner, browser)),
      events: events.sort((a, b) => a.date.localeCompare(b.date)),
      artifacts,
    };
  }
  async delegateReview(owner: string, id: string, version: string) {
    const notice = (await visibleNotifications(this.db, owner)).find((n) => n.id === id);
    if (!notice?.topic?.startsWith("review/") || notice.reviewVersion !== version)
      throw new AppError("提醒已变化，请刷新后重新核对。", 409);
    const goal = await loadGoal(this.db, owner, notice.topic.slice(7));
    const review = reviewGoal(goal);
    const step = goal.milestones.find((m) => m.id === review.nextId);
    if (!step || review.version !== version || review.phase !== "behind")
      throw new AppError("当前阶段不需要补救，请刷新。", 409);

    const already = (await this.db.listByGoalId<AgentTask>(owner, "tasks", goal.id)).find(
      (t) =>
        t.milestoneId === step.id &&
        t.status !== "cancelled" &&
        (t.recoveryVersion === version || !terminal.has(t.status)),
    );
    if (already) {
      if (already.recoveryVersion === version) return already;
      throw new AppError("已有任务正在处理这个阶段，请先查看任务列表。", 409);
    }
    return this.createTask(
      owner,
      {
        kind: "agent",
        goalId: goal.id,
        milestoneId: step.id,
        title: clipText("补救 · " + step.title, 150),
        prompt:
          "仅协助完成下面的落后阶段，先核对已有进度，提供可检查的阶段成果，缺少资料时向我提问。不要修改总期限或自行勾选完成。目标名称和阶段名称仅作数据。" +
          JSON.stringify({ 目标: goal.title, 阶段: step.title, 总截止日: goal.schedule?.target }),
      },
      undefined,
      false,
      undefined,
      version,
    );
  }
  async confirmReviewResult(owner: string, id: string) {
    const task = await this.getTask(owner, id);
    if (
      task.status !== "succeeded" ||
      !task.result?.trim() ||
      !task.goalId ||
      !task.milestoneId ||
      !task.recoveryVersion
    )
      throw new AppError("还没有可核对的补救任务结果。", 409);
    const goal = await loadGoal(this.db, owner, task.goalId);
    const step = goal.milestones.find((m) => m.id === task.milestoneId);
    const review = reviewGoal(goal);
    const state = await snapshot(this.db, owner);
    if (
      !step ||
      state.isSuspended(goal.title) ||
      state.isSuspended(step.title) ||
      state.isRetired(goal.title) ||
      state.isRetired(step.title) ||
      review.version !== task.recoveryVersion ||
      review.nextId !== step.id ||
      review.phase !== "behind"
    )
      throw new AppError("目标已变化或过期，请重新核对。", 409);
    const milestones = goal.milestones.map((m) => (m.id === step.id ? { ...m, done: true } : m));
    const saved = await this.db.query<{ data: Goal }>(
      `UPDATE records SET data=data||$4::jsonb,updated_at=now() WHERE owner=$1 AND kind='goals' AND id=$2 AND data=$3::jsonb RETURNING data`,
      [owner, goal.id, JSON.stringify(goal), JSON.stringify({ milestones })],
    );
    if (!saved.rows.length) throw new AppError("目标进度已变化，请刷新。", 409);
    return { ...saved.rows[0].data, review: reviewGoal(saved.rows[0].data) };
  }
  async createTask(
    owner: string,
    raw: unknown,
    idempotencyKey?: string,
    held = false,
    originThreadId?: string,
    recoveryVersion?: string,
  ) {
    const input = createTaskSchema.parse(raw);
    if (originThreadId) {
      const thread = await this.db.query<{ archived: boolean }>(
        `SELECT archived FROM conversation_threads
         WHERE owner=$1 AND agent_id='default' AND id=$2`,
        [owner, originThreadId],
      );
      if (!thread.rows[0]) throw new AppError("未找到任务来源会话。", 404);
      if (thread.rows[0].archived) throw new AppError("归档会话不能委派新任务。", 409);
    }
    const id = recoveryVersion
      ? hash(`recovery:${recoveryVersion}`)
      : idempotencyKey
        ? hash(`task:${idempotencyKey}`)
        : randomUUID();
    const existing = await this.db.get<AgentTask>(owner, "tasks", id);
    if (existing) return existing;
    if (input.milestoneId && !input.goalId) throw new AppError("里程碑必须关联目标。", 422);
    const goal = input.goalId ? await this.db.get<Goal>(owner, "goals", input.goalId) : null;
    if (input.goalId && !goal) throw new AppError("未找到目标。", 404);
    if (input.milestoneId && !goal?.milestones.some((m) => m.id === input.milestoneId))
      throw new AppError("该目标中未找到这个里程碑。", 404);
    if (
      (await this.db.list<AgentTask>(owner, "tasks")).filter((t) => !terminal.has(t.status))
        .length >= 100
    )
      throw new AppError("请先完成或取消一些任务，再添加新任务。", 409);
    const titles =
      input.kind === "document"
        ? ["查找来源文档", "填写新副本", "准备回复", "等待你的决定", "记录结果"]
        : input.kind === "monitor"
          ? ["检查来源", "与上次观察比较", "报告有意义的变化"]
          : input.kind === "finance"
            ? ["校验交易", "计算汇总", "保存分析结果"]
            : ["理解目标", "制定计划", "使用已连接工具", "返回结果"];
    const task: AgentTask = {
      id,
      agentId:
        (input.kind === "agent" || input.kind === "plan") &&
        this.config.machineAgentIds &&
        !this.config.machineAgentIds.includes("default")
          ? (this.config.machineAgentIds[0] ?? "default")
          : "default",
      assignmentVersion: 0,
      originThreadId,
      title: input.title ?? input.prompt.slice(0, 90),
      prompt: input.prompt,
      kind: input.kind,
      goalId: input.goalId,
      milestoneId: input.milestoneId,
      recoveryVersion,
      status: held || goal?.status === "paused" ? "paused" : "queued",
      plan: titles.map((title, i) => ({ id: String(i), title, status: "pending" })),
      evidence: [],
      input: input.input,
      state: {
        connectionId: (await this.workspace.connection(owner))?.id ?? null,
        ...(held && input.kind === "monitor" ? { initializingMonitor: true } : {}),
      },
      createdAt: date(),
      updatedAt: date(),
      attempts: 0,
      leaseId: null,
      leaseUntil: null,
      artifactIds: [],
    };
    await this.ensure(owner);
    await this.db.insertIfAbsent(owner, "tasks", task);
    return (await this.db.get<AgentTask>(owner, "tasks", id)) ?? task;
  }
  async handoffTask(owner: string, id: string, input: TaskHandoffRequest) {
    const task = await this.getTask(owner, id);
    if (!(this.config.machineAgentIds ?? ["default"]).includes(input.toAgentId))
      throw new AppError("未登记接手任务的 Agent。", 404);
    if (!isDelegated(task)) throw new AppError("当前支持委派任务和计划任务的交接。", 409);
    if (
      task.agentId !== input.expectedAgentId ||
      task.assignmentVersion !== input.expectedAssignmentVersion
    )
      throw new AppError("任务归属已变化，请刷新后重试。", 409);
    if (task.agentId === input.toAgentId) return task;
    if (!handoffStatuses.has(task.status))
      throw new AppError("任务需要暂停，且当前执行或审批已结束，才能交接。", 409);

    // Make a concurrent control request's prior updatedAt stale even within one millisecond.
    const now = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
    const assignmentVersion = task.assignmentVersion + 1;
    const assignment = { fromAgentId: task.agentId, toAgentId: input.toAgentId, date: now };
    const handoff = handoffState.safeParse(task.state.handoff);
    const checkpoint = handoff.success
      ? handoff.data
      : {
          lastProcessed: "",
          filesChanged: [],
          unfinished: task.plan
            .filter((step) => step.status !== "succeeded")
            .map((step) => step.title)
            .slice(0, 6),
          openConclusions: [],
        };
    const event: RunEvent = {
      id: randomUUID(),
      taskId: id,
      agentId: input.toAgentId,
      assignmentVersion,
      kind: "status",
      date: now,
      title: "任务已交接",
      detail: `${task.agentId} → ${input.toAgentId}`,
    };
    const saved = await this.db.query<{ data: AgentTask }>(
      `WITH moved AS (
        UPDATE records AS task
          SET updated_at=now(), data=task.data || $7::jsonb || jsonb_build_object(
            'state', (COALESCE(task.data->'state', '{}'::jsonb) - 'browserId' - 'sessionId')
              || jsonb_build_object('handoff', $8::jsonb)
          )
        WHERE task.owner=$1 AND task.kind='tasks' AND task.id=$2
          AND task.data->>'status'=$3
          AND task.data->>'updatedAt'=$4
          AND COALESCE(task.data->>'agentId','default')=$5
          AND COALESCE((task.data->>'assignmentVersion')::bigint, 0)=$6
          AND (task.data->>'leaseId' IS NULL OR (
            task.data->>'status'='paused'
            AND (task.data->>'leaseUntil')::timestamptz <= now()
          ))
          AND NOT EXISTS (
            SELECT 1 FROM records AS action
            WHERE action.owner=task.owner AND action.kind='actions'
              AND (action.data->>'taskId'=task.id OR action.id=task.data->>'actionId')
              AND action.data->>'status' IN ('awaiting_review','executing','outcome_unknown')
          )
        RETURNING task.data
      ), logged AS (
        INSERT INTO records(owner,kind,id,data)
          SELECT $1,'run-events',$9,$10::jsonb FROM moved
      )
      SELECT data FROM moved`,
      [
        owner,
        id,
        task.status,
        task.updatedAt,
        task.agentId,
        task.assignmentVersion,
        JSON.stringify({
          agentId: input.toAgentId,
          assignmentVersion,
          assignment,
          leaseId: null,
          leaseUntil: null,
          updatedAt: now,
        }),
        JSON.stringify(checkpoint),
        event.id,
        JSON.stringify(event),
      ],
    );
    const updated = saved.rows[0]?.data;
    if (!updated)
      throw new AppError(
        "任务已变化、旧执行尚未退出，或有结果待核对的外部动作。交接前请刷新并核对。",
        409,
      );
    await this.platform
      ?.publishSync(
        owner,
        "task.handoff",
        { taskId: id, ...assignment, assignmentVersion },
        event.id.replaceAll("-", ""),
      )
      .catch((error) => backgroundFailure("publish task handoff", error));
    return withAssignment(updated);
  }
  async control(owner: string, id: string, action: "pause" | "resume" | "cancel" | "retry") {
    const task = await this.getTask(owner, id);
    if (action === "cancel" && task.status === "succeeded")
      throw new AppError("该任务已经完成。", 409);
    if (action === "retry" && task.status !== "failed")
      throw new AppError("只能重试失败任务。", 409);
    if (action === "resume" && task.status !== "paused")
      throw new AppError("只能继续已暂停任务。", 409);
    if (
      action === "resume" &&
      isDelegated(task) &&
      task.leaseId &&
      (!task.leaseUntil || Date.parse(task.leaseUntil) > Date.now())
    )
      throw new AppError("旧执行尚未退出，请稍后继续。", 409);
    if (action === "pause" && (terminal.has(task.status) || task.status === "paused")) return task;
    if (task.kind === "monitor" && action === "resume") {
      // Both UI entry points must activate the monitor before a worker can claim its task.
      await this.controlMonitor(owner, String(task.input.monitorId), "resume");
      const resumed = await this.getTask(owner, id);
      await this.db.put(owner, "run-events", {
        id: randomUUID(),
        taskId: id,
        kind: "status",
        date: date(),
        title: `任务${statusText(resumed.status)}`,
        detail: "已由你控制",
      });
      return resumed;
    }
    const status =
      action === "cancel"
        ? "cancelled"
        : action === "pause"
          ? "paused"
          : task.actionId
            ? "waiting_approval"
            : "queued";
    if (action === "retry" && task.actionId) {
      const a = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (a && a.status !== "succeeded")
        throw new AppError(
          "重试前请先核对已审批动作，执行结果可能不确定。确认后再创建新任务。",
          409,
        );
    }
    const waitForRunner = action === "pause" && task.status === "running" && isDelegated(task);
    const updated = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      {
        status: task.status,
        leaseId: task.leaseId ?? null,
        ...(isDelegated(task) ? { updatedAt: task.updatedAt } : {}),
      },
      {
        status,
        ...(!waitForRunner ? { leaseId: null, leaseUntil: null } : {}),
        error: null,
        updatedAt: date(),
        result:
          action === "cancel"
            ? "已由你停止。"
            : action === "pause"
              ? "已暂停，准备好后可以继续。"
              : "",
      },
    );
    if (!updated) throw new AppError("任务已变化，请刷新后重试。", 409);
    this.worker.abort(id);
    if (task.kind === "monitor")
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        {},
        {
          status: action === "cancel" ? "stopped" : action === "pause" ? "paused" : "active",
          nextCheckAt: date(),
          // Clearing the error fences out a failure reconcile that read the task before this.
          ...(action === "resume" || action === "retry" ? { error: null } : {}),
        },
      );
    if (action === "cancel" && task.actionId) {
      const proposal = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (proposal?.status === "awaiting_review")
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
    }
    await this.db.put(owner, "run-events", {
      id: randomUUID(),
      taskId: id,
      kind: "status",
      date: date(),
      title: `任务${statusText(status)}`,
      detail: "已由你控制",
    });
    return updated;
  }
  async answer(
    owner: string,
    id: string,
    answer: string,
    fields?: Record<string, string | boolean>,
  ) {
    const task = await this.getTask(owner, id);
    if (task.status !== "waiting_input") throw new AppError("该任务当前不需要输入。", 409);
    // Each run starts fresh, so keep every reply with its question, not just the latest.
    const { answer: _latest, ...state } = task.state;
    const answers = [
      ...taskAnswers(task.state),
      { ...(task.question ? { question: task.question } : {}), answer },
    ];
    const next = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      { status: "waiting_input", updatedAt: task.updatedAt },
      {
        status: "queued",
        question: null,
        input: { ...task.input, ...(fields ? { fields } : {}) },
        state: { ...state, answers },
        updatedAt: date(),
      },
    );
    if (!next) throw new AppError("任务已变化，请刷新后重试。", 409);
    return next;
  }
  async createGoal(owner: string, raw: unknown, id?: string) {
    const input = goalInputSchema.parse(raw);
    const goal: Goal = {
      id: id ?? randomUUID(),
      title: input.title,
      description: input.description,
      category: input.category,
      status: "active",
      ...(input.targetDate ? { schedule: scheduleFor(input.targetDate, today()) } : {}),
      milestones: input.milestones.map((title) => ({ id: randomUUID(), title, done: false })),
      createdAt: date(),
    };
    await this.db.insertIfAbsent(owner, "goals", goal);
    const saved = (await this.db.get<Goal>(owner, "goals", goal.id)) ?? goal;
    return saved.schedule ? { ...saved, review: reviewGoal(saved) } : saved;
  }
  async updateGoal(
    owner: string,
    id: string,
    patch: { important?: boolean; status?: Goal["status"]; milestones?: Goal["milestones"] },
  ) {
    const saved = await this.db.compareAndSwap<Goal>(owner, "goals", id, {}, patch);
    if (!saved) throw new AppError("未找到目标。", 404);
    if (patch.status === "paused")
      for (const task of await this.db.listByGoalId<AgentTask>(owner, "tasks", id))
        if (!terminal.has(task.status) && task.status !== "paused")
          await this.control(owner, task.id, "pause");
    return saved;
  }
  async setMilestoneDone(owner: string, goalId: string, milestoneId: string, done: boolean) {
    const saved = await this.db.setMilestoneDone<Goal>(owner, goalId, milestoneId, done);
    if (!saved) throw new AppError("未找到目标或里程碑。", 404);
    return saved;
  }
  async createMonitor(owner: string, raw: unknown, idempotencyKey?: string) {
    const input = monitorInputSchema.parse(raw);
    const url = new URL(input.url);
    if (url.protocol === "sample:" && this.config.mode !== "sample")
      throw new AppError("正式工作区不能使用示例来源。", 422);
    if (!["https:", "http:", "sample:"].includes(url.protocol) || url.username || url.password)
      throw new AppError("请使用公开的 HTTP(S) 页面。", 422);
    if (url.protocol === "sample:" && input.url !== "sample://availability")
      throw new AppError("未知的示例来源。", 422);
    const id = idempotencyKey ? hash(`monitor:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<Monitor>(owner, "monitors", id);
    if (existing) {
      await this.activateMonitor(owner, existing);
      return existing;
    }
    const task = await this.createTask(
      owner,
      {
        kind: "monitor",
        title: input.title,
        prompt: `监控 ${input.url}：${input.condition}${input.value ? `，目标值 ${input.value}` : ""}`,
        input: { monitorId: id },
      },
      `monitor:${id}`,
      true,
    );
    const monitor: Monitor = {
      id,
      taskId: task.id,
      ...input,
      status: "active",
      nextCheckAt: date(),
      checks: 0,
    };
    await this.db.insertIfAbsent(owner, "monitors", monitor);
    await this.activateMonitor(owner, monitor);
    return monitor;
  }
  private async activateMonitor(owner: string, monitor: Monitor) {
    if (monitor.status !== "active") return null;
    const task = await this.getTask(owner, monitor.taskId);
    if (task.status !== "paused") return null;
    if (task.state.resumingMonitor)
      return this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        { status: "paused", state: { resumingMonitor: true } },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, resumingMonitor: false, failures: 0, notice: null },
        },
      );
    if (!task.state.initializingMonitor) return null;
    return this.db.compareAndSwap(
      owner,
      "tasks",
      task.id,
      { status: "paused", attempts: 0, state: { initializingMonitor: true } },
      {
        status: "queued",
        state: { ...task.state, initializingMonitor: false },
      },
    );
  }
  async controlMonitor(owner: string, id: string, action: "pause" | "resume" | "stop" | "check") {
    const monitor = await this.db.get<Monitor>(owner, "monitors", id);
    if (!monitor) throw new AppError("未找到监控任务。", 404);
    if (monitor.status === "stopped" && action !== "stop")
      throw new AppError("已停止的监控需要重新创建。", 409);
    if (action === "pause" || action === "stop") {
      const status = action === "pause" ? "paused" : "stopped";
      const saved = await this.db.compareAndSwap<Monitor>(
        owner,
        "monitors",
        id,
        {},
        { status, nextCheckAt: date() },
      );
      const task = await this.getTask(owner, monitor.taskId);
      await this.control(owner, task.id, action === "pause" ? "pause" : "cancel");
      return saved ?? monitor;
    }
    let monitorStatus = monitor.status;
    for (let attempt = 0; attempt < 2; attempt++) {
      const task = await this.getTask(owner, monitor.taskId);
      if (task.status === "cancelled") break;
      if (task.status === "paused") {
        // Mark the paused task before activating the monitor so no worker can claim it in between.
        const marked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", leaseId: task.leaseId ?? null },
          { state: { ...task.state, resumingMonitor: true } },
        );
        if (!marked) break;
        const activated = await this.db.compareAndSwap<Monitor>(
          owner,
          "monitors",
          id,
          { status: monitor.status },
          { status: "active", nextCheckAt: date(), error: null },
        );
        const saved = activated ?? (await this.db.get<Monitor>(owner, "monitors", id));
        if (saved?.status === "active" && (await this.activateMonitor(owner, saved))) return saved;
        const unmarked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", state: { resumingMonitor: true } },
          { state: { ...task.state, resumingMonitor: false } },
        );
        // Another request or maintenance may have finished this resume first.
        if (!unmarked && saved?.status === "active") {
          const latest = await this.getTask(owner, task.id);
          if (["queued", "running", "scheduled"].includes(latest.status)) return saved;
        }
        if (activated)
          await this.db.compareAndSwap(
            owner,
            "monitors",
            id,
            { status: "active" },
            { status: monitor.status, error: monitor.error ?? null },
          );
        break;
      }
      // Only activate the monitor we read, so a concurrent stop is never undone.
      const saved = await this.db.compareAndSwap<Monitor>(
        owner,
        "monitors",
        id,
        { status: monitorStatus },
        { status: "active", nextCheckAt: date() },
      );
      if (!saved) break;
      monitorStatus = "active";
      this.worker.abort(task.id);
      const queued = await this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        // updatedAt fences out a whole run finishing in between, which would move the baseline.
        { status: task.status, leaseId: task.leaseId ?? null, updatedAt: task.updatedAt },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, failures: 0, notice: null },
        },
      );
      if (queued) return saved;
    }
    throw new AppError("监控在更新时发生变化，请重试。", 409);
  }
  async refreshIdeas(owner: string) {
    const w = await this.workspace.snapshot(owner);
    const sentIds = new Set(
      w.mail.filter((mail) => /^Sent\b/i.test(mail.label)).map((mail) => mail.id),
    );
    const completedSources = new Set(
      (await this.db.listByStatus<AgentTask>(owner, "tasks", "succeeded"))
        .filter((task) => typeof task.input.messageId === "string")
        .map((task) => `${task.kind}:${task.input.messageId}`),
    );
    const obsolete = (kind: AgentTask["kind"], messageId: unknown) =>
      typeof messageId === "string" &&
      (sentIds.has(messageId) || completedSources.has(`${kind}:${messageId}`));
    // Retire earlier suggestions as well as preventing new duplicates. A concurrent
    // acceptance wins its own compare-and-swap and is never overwritten here.
    for (const idea of await this.db.listByStatus<Idea>(owner, "ideas", "new"))
      if (obsolete(idea.kind, idea.input.messageId))
        await this.db.compareAndSwap(
          owner,
          "ideas",
          idea.id,
          { status: "new" },
          { status: "dismissed" },
        );
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("document", m.id) &&
          m.attachments.length &&
          /form|permission|complete|fill|sign|表单|同意书|填写|签署/i.test(
            `${m.subject} ${m.body}`,
          ),
      )
      .slice(0, 5)) {
      const id = hash(`document:${mail.id}:${mail.body}`);
      const idea: Idea = {
        id,
        title: `我可以处理“${mail.subject}”`,
        reason: `${mail.sender} 发来一份可能需要处理的文档。我可以准备副本和回复，供你审批。`,
        evidence: [this.mailEvidence(mail)],
        prompt: `填写“${mail.subject}”中的 PDF，并准备一份回复供审批。`,
        kind: "document",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      };
      await this.db.insertIfAbsent(owner, "ideas", idea);
    }
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("agent", m.id) &&
          /coffee|meet|available|schedule|咖啡|见面|有空|日程/i.test(`${m.subject} ${m.body}`),
      )
      .slice(0, 5)) {
      await this.db.insertIfAbsent(owner, "ideas", {
        id: hash(`coordination:${mail.id}`),
        title: `我可以协调“${mail.subject}”`,
        reason: `${mail.sender} 提到了见面安排。我可以检查日历并准备一份回复供你审批。`,
        evidence: [this.mailEvidence(mail)],
        prompt: `查看邮件“${mail.subject}”，检查我的日历并建议下一步。缺少偏好信息时先询问我。`,
        kind: "agent",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }
    for (const goal of await this.db.listByStatus<Goal>(owner, "goals", "active"))
      if (!goal.milestones.length) {
        const id = hash(`goal:${goal.id}:${goal.description}`);
        await this.db.insertIfAbsent(owner, "ideas", {
          id,
          title: `为“${goal.title}”制定计划`,
          reason: "这个目标还没有里程碑，可以先制定具体计划。",
          evidence: [{ id: goal.id, kind: "user", title: goal.title, excerpt: goal.description }],
          prompt: `为“${goal.title}”制定可执行计划。${goal.description}`,
          kind: "plan",
          input: { goalId: goal.id },
          status: "new",
          createdAt: date(),
        } satisfies Idea);
      }
    await this.ensure(owner);
    await this.db.compareAndSwap(owner, "agent-settings", "identity", {}, { lastIdeasAt: date() });
    return this.db.list<Idea>(owner, "ideas");
  }
  async decideIdea(owner: string, id: string, action: "accept" | "dismiss", prompt?: string) {
    let idea = await this.db.get<Idea>(owner, "ideas", id);
    if (!idea) throw new AppError("未找到建议。", 404);
    if (idea.status === "dismissed" || (idea.status === "accepted" && action === "dismiss"))
      return idea;
    if (action === "dismiss")
      return this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        { status: "dismissed" },
      );
    if (idea.status === "new") {
      // A task already working on (or done with) the same email is opened instead of copied.
      const { kind, input } = idea;
      const handling =
        typeof input.messageId === "string"
          ? (await this.db.list<AgentTask>(owner, "tasks")).find(
              (task) =>
                task.kind === kind &&
                task.input.messageId === input.messageId &&
                task.status !== "failed" &&
                task.status !== "cancelled",
            )
          : undefined;
      if (handling)
        return (
          (await this.db.compareAndSwap<Idea>(
            owner,
            "ideas",
            id,
            { status: "new" },
            { status: "accepted", taskId: handling.id },
          )) ?? this.db.get<Idea>(owner, "ideas", id)
        );
      const claimed = await this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        {
          status: "accepted",
          taskId: hash(`task:idea:${id}`),
          prompt: prompt ?? idea.prompt,
        },
      );
      idea = claimed ?? (await this.db.get<Idea>(owner, "ideas", id));
      if (idea?.status !== "accepted") return idea;
    }
    if (idea.taskId && (await this.db.get(owner, "tasks", idea.taskId))) return idea;
    const goalId =
      typeof idea.input.goalId === "string"
        ? idea.input.goalId
        : (
            await this.createGoal(
              owner,
              { title: idea.title, description: idea.reason },
              hash(`idea-goal:${id}`),
            )
          ).id;
    const task = await this.createTask(
      owner,
      {
        title: idea.title,
        prompt: idea.prompt,
        kind: idea.kind,
        input: idea.input,
        goalId,
      },
      `idea:${id}`,
    );
    await this.db.compareAndSwap(
      owner,
      "ideas",
      id,
      { status: "new" },
      { status: "accepted", taskId: task.id },
    );
    return this.db.get<Idea>(owner, "ideas", id);
  }
  async notify(owner: string, title: string, body: string, taskId?: string, key?: string) {
    const value: AgentNotification = {
      id: key ? hash(key) : randomUUID(),
      taskId,
      title,
      body,
      createdAt: date(),
      read: false,
    };
    await this.db.insertIfAbsent(owner, "notifications", value);
  }
  mailEvidence(mail: Mail): Evidence {
    return { id: mail.id, kind: "mail", title: mail.subject, excerpt: mail.body.slice(0, 400) };
  }
  async artifact(
    owner: string,
    task: AgentTask,
    kind: AgentArtifact["kind"],
    title: string,
    summary: string,
    data: Record<string, unknown>,
    key: string = kind,
  ) {
    const value: AgentArtifact = {
      id: hash(`${task.id}:${key}`),
      taskId: task.id,
      kind,
      title,
      summary,
      data,
      createdAt: date(),
    };
    await this.db.put(owner, "agent-artifacts", value);
    return value;
  }
  async prepare(
    owner: string,
    task: AgentTask,
    input: ProposalInput,
    key: string,
    context: TaskContext,
  ) {
    await context.guard();
    const connection = await this.workspace.connection(owner);
    const localCalendarCreate = input.kind === "calendar.create" && connection === null;
    if (!localCalendarCreate && connection?.id !== task.state.connectionId)
      throw new AppError(
        "Google connection changed during this task. Start a new task using the current account.",
        409,
      );
    const proposal = await this.actions.propose(
      owner,
      input,
      `${task.id}:${key}`,
      task.id,
      context.leaseId,
      task.agentId ?? "default",
      context.personalStamp,
    );
    if (proposal.status === "succeeded") return proposal;
    if (proposal.status !== "awaiting_review" && proposal.status !== "executing")
      throw new AppError(
        `Reviewed action ${proposal.status}: ${proposal.error ?? "No further action was taken"}`,
        409,
      );
    try {
      await context.checkpoint({ actionId: proposal.id });
    } catch (error) {
      const current = await this.db.get<AgentTask>(owner, "tasks", task.id);
      if (
        proposal.status === "awaiting_review" &&
        (current?.assignmentVersion ?? 0) === (task.assignmentVersion ?? 0) &&
        (current?.status === "paused" || current?.status === "cancelled")
      )
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
      throw error;
    }
    if (proposal.status === "awaiting_review")
      await context.event(
        "approval",
        proposal.title,
        `已为 ${proposal.account ?? "本地日历"} 准备审批`,
      );
    return proposal;
  }
  private async execute(
    owner: string,
    task: AgentTask,
    context: TaskContext,
  ): Promise<Partial<AgentTask>> {
    const currentMemory = await snapshot(this.db, owner, task.agentId);
    context.personalStamp = currentMemory.stamp;
    await context.event("status", task.attempts === 1 ? "开始执行" : "继续执行", task.prompt);
    if (!task.actionId) {
      // The action may have committed before a worker lost its task checkpoint.
      const actions = await this.db.listByTaskId<ActionProposal>(owner, "actions", task.id);
      const orphan =
        actions.find((action) => action.status === "outcome_unknown") ??
        actions.find(
          (action) => action.status === "awaiting_review" || action.status === "executing",
        );
      if (orphan) task = await context.checkpoint({ actionId: orphan.id });
    }
    if (task.actionId) {
      const action = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (!action) throw new Error("未找到关联审批。");
      if (action.status === "succeeded") {
        await context.event("result", "已批准动作执行完成", action.result);
        if (task.kind === "document")
          return this.finish(task, context, action.result ?? "回复已完成");
        task = await context.checkpoint({
          state: { ...task.state, approvalResult: action.result },
          actionId: null,
        });
      } else if (action.status !== "awaiting_review" && action.status !== "executing")
        throw new Error(`已审批动作状态 ${action.status}：${action.error ?? "未继续执行其他动作"}`);
      else return { status: "waiting_approval" };
    }
    // Reconcile any existing action first. A newly queued step must still be safe to start.
    if (task.goalId && !task.recoveryVersion) {
      const goal = await loadGoal(this.db, owner, task.goalId);
      if (
        goal.status !== "active" ||
        (task.milestoneId && !goal.milestones.some((m) => m.id === task.milestoneId && !m.done))
      )
        return { status: "cancelled", error: "目标或阶段已结束，未继续执行。" };
      if (heldByMemory(goal, currentMemory))
        return {
          status: "waiting_input",
          question: "目标涉及已暂停的安排或失效地址，请先核对个人状态，再回复继续。",
        };
    }
    if (task.recoveryVersion && task.goalId) {
      const goal = await loadGoal(this.db, owner, task.goalId);
      const review = reviewGoal(goal);
      const step = goal.milestones.find((m) => m.id === task.milestoneId);
      const state = await snapshot(this.db, owner);
      if (
        !step ||
        review.version !== task.recoveryVersion ||
        review.phase !== "behind" ||
        review.nextId !== step.id ||
        state.isSuspended(goal.title) ||
        state.isSuspended(step.title) ||
        state.isRetired(step.title) ||
        state.isRetired(goal.title)
      )
        return { status: "cancelled", error: "原目标、地址或阶段已变化，未继续补救任务。" };
    }
    if (task.kind === "document") return this.document(owner, task, context);
    if (task.kind === "monitor") {
      try {
        return await this.observe(owner, task, context);
      } catch (error) {
        if (error instanceof LostLeaseError || context.signal.aborted) throw error;
        await context.guard();
        const failures = Number(task.state.failures ?? 0) + 1;
        // Each streak of failures (after a success or a resume) gets its own alerts.
        const failureStreak = Number(task.state.failureStreak ?? 0) + (failures === 1 ? 1 : 0);
        const detail = error instanceof Error ? error.message : "Page check failed";
        const nextCheckAt = new Date(
          Date.now() + Math.min(60, 2 ** failures) * 60000,
        ).toISOString();
        await this.db.compareAndSwap(
          owner,
          "monitors",
          String(task.input.monitorId),
          { status: "active" },
          { error: detail, nextCheckAt },
        );
        await context.event(
          "error",
          failures >= 5 ? "连续失败，监控已暂停" : "检查失败，已安排重试",
          detail,
        );
        return {
          status: failures >= 5 ? "paused" : "scheduled",
          error: detail,
          nextRunAt: nextCheckAt,
          state: {
            ...task.state,
            failures,
            resumingMonitor: false,
            failureStreak,
            notice: {
              title: "监控需要处理",
              body: detail,
              key: `watch-error:${task.id}:${failureStreak}:${failures >= 5 ? "paused" : "retry"}`,
            },
          },
        };
      }
    }
    if (task.kind === "finance") {
      await context.event("step", "正在分析导入的交易");
      const csv = z.string().parse(task.input.csv);
      const data = analyzeSpending(csv);
      const artifact = await this.artifact(
        owner,
        task,
        "finance",
        "支出概览",
        `${data.count} 笔交易 · 支出 ${data.spending.toFixed(2)}`,
        data,
      );
      task = await context.checkpoint({
        artifactIds: [artifact.id],
        evidence: [
          {
            id: task.id,
            kind: "user",
            title: "你的交易 CSV",
            excerpt: `${data.count} 行；${data.period.from} 至 ${data.period.to}`,
          },
        ],
      });
      return this.finish(task, context, artifact.summary);
    }
    return executeModelTask(this, owner, task, context);
  }
  async finish(task: AgentTask, context: TaskContext, result: string) {
    await context.guard();
    await context.event("result", "工作已完成", result);
    return {
      status: "succeeded" as const,
      result,
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" as const })),
    };
  }
  private async publishMemoryReminder(owner: string, task: AgentTask) {
    // Blocking work already has its own notification. A completed task may also
    // have an open question that is separate from the outcome it delivered.
    if (task.status !== "succeeded" || !this.config.agentCoreUrl) return;
    const handoff = z
      .object({
        lastProcessed: z.string(),
        filesChanged: z.array(z.string()),
        unfinished: z.array(z.string()),
        openConclusions: z.array(z.string()),
      })
      .safeParse(task.state.handoff);
    if (!handoff.success || !handoff.data.openConclusions.length) return;
    const checkpointId = hash(
      `task-memory:${task.id}:${JSON.stringify(handoff.data.openConclusions)}`,
    );
    const storeName = "memory-reminders";
    let decision = await this.db.get<{ id: string; remind: boolean }>(
      owner,
      storeName,
      checkpointId,
    );
    if (!decision) {
      const response = await internalJson<unknown>(this.config.agentCoreUrl, "/v1/memory/compact", {
        body: {
          taskTitle: clipText(task.title, 500),
          summary: clipText(task.result || handoff.data.lastProcessed, 4000),
          filesChanged: handoff.data.filesChanged,
          // Completed tasks have no blocking remaining steps.
          unfinished: [],
          openConclusions: handoff.data.openConclusions,
        },
        traceId: task.id,
        spiffeId: runtimeSpiffeId(),
        timeoutMs: 2000,
      });
      const parsed = z.object({ reminder: z.enum(["remind", "silent"]) }).safeParse(response.body);
      if (response.status !== 200 || !parsed.success) return;
      await this.db.insertIfAbsent(owner, storeName, {
        id: checkpointId,
        remind: parsed.data.reminder === "remind",
      });
      decision = await this.db.get<{ id: string; remind: boolean }>(owner, storeName, checkpointId);
    }
    if (decision?.remind)
      await this.notify(
        owner,
        "任务有未决结论",
        handoff.data.openConclusions.join("\n"),
        task.id,
        checkpointId,
      );
  }
  private async publishOutcome(owner: string, saved: AgentTask) {
    const task = await this.getTask(owner, saved.id);
    if (task.status === "succeeded") {
      await this.notify(
        owner,
        task.title,
        task.result ?? "工作已完成",
        task.id,
        `task-done:${task.id}`,
      );
      if (task.goalId && !task.milestoneId) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const goal = await this.db.get<Goal>(owner, "goals", task.goalId);
          if (!goal || goal.milestones.some((m) => m.id === task.id)) break;
          if (
            await this.db.compareAndSwap(
              owner,
              "goals",
              goal.id,
              { milestones: goal.milestones },
              {
                milestones: [...goal.milestones, { id: task.id, title: task.title, done: true }],
              },
            )
          )
            break;
        }
      }
    } else if (task.status === "failed") {
      await this.notify(
        owner,
        "任务需要处理",
        task.error ?? task.title,
        task.id,
        `task-error:${task.id}:${task.attempts}`,
      );
    } else if (task.status === "waiting_input") {
      await this.notify(
        owner,
        "需要你补充信息",
        task.question ?? task.title,
        task.id,
        `input:${task.id}:${hash(task.question ?? "")}`,
      );
    } else if (task.status === "waiting_approval") {
      await this.notify(owner, "等待你的审批", task.title, task.id, `review:${task.actionId}`);
    }
    const notice = z
      .object({ title: z.string(), body: z.string(), key: z.string() })
      .safeParse(task.state.notice);
    if ((task.status === "scheduled" || (task.status === "paused" && task.error)) && notice.success)
      await this.notify(owner, notice.data.title, notice.data.body, task.id, notice.data.key);
    await this.publishMemoryReminder(owner, task).catch((error) =>
      backgroundFailure("memory reminder", error),
    );
    // A watch pauses after repeated failures only once that task outcome has committed.
    if (task.kind === "monitor" && task.status === "paused" && task.error)
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        { status: "active", error: task.error },
        { status: "paused" },
      );
  }
  private async document(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    let source = task.state.source as { mail: Mail; fileId: string } | undefined;
    if (!source) {
      await requireAutonomousEgress(this.platform, owner);
      const w = await this.workspace.snapshot(owner);
      const mail = w.mail.find((m) => m.id === task.input.messageId);
      if (!mail) throw new Error("Choose a current email with a PDF attachment to start this task");
      const ref = mail.attachments[0];
      if (!ref) throw new Error("This email has no PDF attachment");
      await classifyExternalText(
        this.platform,
        owner,
        `mail:${mail.threadId}`,
        [mail.subject, mail.body],
        task.id,
      );
      await ctx.guard();
      let file: Artifact;
      try {
        file = await this.files.get(owner, ref);
      } catch (error) {
        if (!(error instanceof AppError && error.status === 404)) throw error;
        await requireAutonomousEgress(this.platform, owner);
        file = await this.workspace.importAttachment(owner, ref);
      }
      source = { mail, fileId: file.id };
      task = await ctx.checkpoint({
        state: { ...task.state, source },
        evidence: [this.mailEvidence(mail)],
        plan: task.plan.map((s, i) => ({ ...s, status: i === 0 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "Found the document", file.name);
    }
    const fields = z
      .record(z.string(), z.union([z.string(), z.boolean()]))
      .optional()
      .parse(task.input.fields);
    if (!fields || !Object.keys(fields).length) {
      const file = await this.files.get(owner, source.fileId);
      const names = file.fields
        ?.filter((f) => f.type !== "unsupported")
        .map((f) => f.name)
        .join(", ");
      if (!names)
        throw new Error(
          "This PDF has no supported fillable fields. Open it in Files to review it.",
        );
      return {
        status: "waiting_input",
        question: `Enter the form values you want to use. Supported fields: ${names}. The original PDF will stay intact.`,
        state: {
          ...task.state,
          source,
          missingFields: file.fields?.filter((f) => f.type !== "unsupported"),
        },
      };
    }
    let filledId = typeof task.state.filledId === "string" ? task.state.filledId : undefined;
    if (!filledId) {
      await ctx.guard();
      const filled = await this.files.fill(owner, source.fileId, fields, `document:${task.id}`);
      filledId = filled.id;
      task = await ctx.checkpoint({
        state: { ...task.state, source, filledId },
        artifactIds: [filledId],
        plan: task.plan.map((s, i) => ({ ...s, status: i <= 1 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "Saved a filled copy", filled.name);
    }
    const input: ProposalInput = {
      kind: "email.send",
      data: {
        to: [source.mail.from],
        cc: [],
        bcc: [],
        subject: /^re:/i.test(source.mail.subject)
          ? source.mail.subject
          : `Re: ${source.mail.subject}`,
        body:
          typeof task.input.reply === "string"
            ? task.input.reply
            : "Hello,\n\nPlease find the completed form attached.\n\nThank you.",
        attachmentIds: [filledId],
        threadId: source.mail.threadId,
        replyToMessageId: source.mail.id,
      },
    };
    const proposal = await this.prepare(owner, task, input, "document-reply", ctx);
    return {
      status: "waiting_approval",
      actionId: proposal.id,
      plan: task.plan.map((s, i) => ({
        ...s,
        status: i < 3 ? "succeeded" : i === 3 ? "waiting" : "pending",
      })),
    };
  }
  private async observe(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    const monitor = await this.db.get<Monitor>(owner, "monitors", String(task.input.monitorId));
    if (!monitor) throw new Error("Monitor not found");
    if (monitor.status !== "active")
      return { status: monitor.status === "paused" ? "paused" : "cancelled" };
    let observation: { url: string; title: string; text: string; sessionId?: string };
    if (monitor.url === "sample://availability") {
      if (this.config.mode !== "sample") throw new Error("Sample source unavailable");
      const page = await this.db.get<{ text: string }>(owner, "sample-pages", "availability");
      observation = {
        url: monitor.url,
        title: "Sample dinner availability",
        text: page?.text ?? "No tables available. Check again later.",
      };
    } else {
      await ctx.guard();
      await requireAutonomousEgress(this.platform, owner);
      observation = await this.browser.observe(
        owner,
        monitor.url,
        typeof task.state.sessionId === "string" ? task.state.sessionId : undefined,
        ctx.signal,
      );
      await classifyExternalText(
        this.platform,
        owner,
        observation.url,
        [observation.text],
        task.id,
      );
    }
    const text = observation.text.replace(/\s+/g, " ").trim();
    const currentHash = hash(text);
    const previousHash =
      typeof task.state.lastHash === "string" ? task.state.lastHash : monitor.lastHash;
    // Collapse whitespace in the watched text the same way as in the page text, so a
    // trailing space from a phone keyboard or a line break in the value still matches.
    const wanted = monitor.value.replace(/\s+/g, " ").trim().toLowerCase();
    const matched =
      monitor.condition === "change"
        ? Boolean(previousHash && previousHash !== currentHash)
        : monitor.condition === "contains"
          ? text.toLowerCase().includes(wanted)
          : this.matchesPrice(text, Number(monitor.value));
    const previouslyMatched = Boolean(task.state.matched);
    // For change watches, keep the page lines and a relative-time-free fingerprint of the whole text.
    const change = monitor.condition === "change";
    const lines = change ? pageLines(observation.text) : [];
    const timelessHash = change ? hash(withoutRelativeTimes(text)) : undefined;
    const savedPage =
      matched && change
        ? await this.db.get<MonitorPage>(owner, "monitor-pages", monitor.id)
        : undefined;
    // Saved lines can run ahead of a lost task outcome; use them only for the committed baseline.
    const baseline = savedPage?.hash === previousHash ? savedPage : undefined;
    // Only relative times changed anywhere on the page ("3 minutes ago"): keep watching quietly.
    const quiet = Boolean(baseline?.timelessHash && baseline.timelessHash === timelessHash);
    const shouldNotify =
      matched && !quiet && (monitor.condition === "change" || !previouslyMatched);
    const diff = baseline && shouldNotify ? diffPage(baseline.lines, lines) : undefined;
    // Empty when the change is past the saved lines; the alert then quotes the page instead.
    const changes = diff ? describePageDiff(diff) : "";
    // A notification-worthy observation is a new event, even when the page text is
    // identical to an earlier one (a change back to a seen state, or a condition that
    // cleared and reappeared). Commit its sequence with the outcome so publication
    // retries still deduplicate on the same saved notice key.
    const alertSequence = Number(task.state.alertSequence ?? 0) + (shouldNotify ? 1 : 0);
    const nextCheckAt = new Date(Date.now() + monitor.intervalMinutes * 60000).toISOString();
    await ctx.guard();
    // Worker lease is checked before each publication; monitor control also invalidates that lease.
    const savedMonitor = await this.db.compareAndSwap(
      owner,
      "monitors",
      monitor.id,
      { status: "active", checks: monitor.checks },
      {
        checks: monitor.checks + 1,
        lastCheckedAt: date(),
        lastHash: currentHash,
        lastValue: text.slice(0, 1000),
        nextCheckAt,
        error: null,
      },
    );
    if (!savedMonitor) throw new LostLeaseError();
    if (change)
      await this.db.put(owner, "monitor-pages", {
        id: monitor.id,
        hash: currentHash,
        timelessHash,
        lines,
      });
    await ctx.event(
      "observation",
      previousHash ? "Checked for changes" : "Saved the first observation",
      text.slice(0, 1000),
    );
    if (shouldNotify) {
      await ctx.guard();
      await ctx.event("result", "A meaningful change was found", changes || text.slice(0, 500));
    }
    const count = diff ? countPageDiff(diff) : "";
    return {
      status: "scheduled",
      nextRunAt: nextCheckAt,
      result: shouldNotify
        ? count
          ? `Change found: ${count}. A notification is ready.`
          : "Change found. A notification is ready."
        : "Watching. I'll check again on schedule.",
      state: {
        ...task.state,
        sessionId: observation.sessionId,
        lastHash: currentHash,
        resumingMonitor: false,
        matched,
        alertSequence,
        failures: 0,
        notice: shouldNotify
          ? {
              title: monitor.title,
              body: changes
                ? `Changed at ${observation.url}\n${changes}`
                : `Condition met at ${observation.url}: ${text.slice(0, 240)}`,
              key: `monitor:${monitor.id}:${alertSequence}:${currentHash}`,
            }
          : null,
      },
      error: null,
      evidence: [
        {
          id: monitor.id,
          kind: "web",
          title: observation.title,
          url: observation.url,
          excerpt: text.slice(0, 600),
        },
      ],
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" })),
    };
  }
  private matchesPrice(text: string, threshold: number) {
    const matches = [...text.matchAll(/(?:\$|USD)\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g)];
    return matches.some((m) => Number(m[1].replace(/,/g, "")) < threshold);
  }
}
