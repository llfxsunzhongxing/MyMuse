import {
  ArrowRight,
  Bell,
  CalendarDays,
  ChevronRight,
  CircleDollarSign,
  FileText,
  Globe2,
  Heart,
  Lightbulb,
  ListChecks,
  Mail,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
  Target,
  Users,
  X,
} from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, Linking, Pressable, Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import type { Artifact, BrowserSession } from "../../../packages/domain/src";
import type {
  AgentArtifact,
  AgentMemory,
  AgentNotification,
  AgentTask,
  Evidence,
  Goal,
  GoalCoordination,
  GoalReview,
  Idea,
  Monitor,
  RunEvent,
} from "../../../packages/domain/src/agent";
import { type Conflict, goalConflicts } from "../../../packages/domain/src/goal-conflicts";
import { useAgentWorkspace } from "./agent-workspace";
import { localizeError, localizeRunEventText } from "./localization";
import { ActivityScreen, ConnectionsScreen } from "./screens";
import {
  Button,
  Card,
  CheckRow,
  Chip,
  colors,
  DynamicContent,
  Empty,
  ErrorNotice,
  Field,
  LinkRow,
  Mascot,
  resultSummary,
  SectionHeading,
  Sheet,
  s,
} from "./ui";
import { useWorkspace } from "./workspace";

export function statusLabel(value: string) {
  const labels: Record<string, string> = {
    queued: "排队中",
    running: "运行中",
    scheduled: "已计划",
    waiting_input: "等待输入",
    waiting_approval: "等待审批",
    paused: "已暂停",
    succeeded: "已完成",
    failed: "失败",
    cancelled: "已取消",
    pending: "待处理",
    waiting: "等待中",
    plan: "计划",
    report: "报告",
    comparison: "对比",
    document: "文档",
    finance: "财务",
    agent: "通用",
    step: "步骤",
    observation: "观察",
    approval: "审批",
    result: "结果",
    error: "错误",
    status: "状态",
    active: "进行中",
    completed: "已完成",
    stopped: "已停止",
    proposed: "已提议",
    approved: "已批准",
    executing: "执行中",
    committed: "已提交",
    outcome_unknown: "结果未知",
    missing: "尚未创建",
  };
  return labels[value] || value.replace(/_/g, " ");
}
function stamp(value?: string) {
  return value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "尚未检查";
}
function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
function activeTask(task: AgentTask) {
  return !["succeeded", "failed", "cancelled"].includes(task.status);
}
export function AgentStatus() {
  const { data, error, refresh } = useAgentWorkspace();
  if (data?.worker.running && !error) return null;
  return (
    <View style={{ gap: 8 }}>
      <ErrorNotice error={error ? `Agent 更新暂不可用。${localizeError(error)}` : ""} />
      {!!error && (
        <Button small onPress={() => void refresh().catch(() => {})}>
          重新连接 Agent
        </Button>
      )}
      {!data && !error && <ActivityIndicator color={colors.blueDark} />}
      {data && !data.worker.running && (
        <Text style={s.small}>任务执行器离线，重新连接后会继续已保存的工作。</Text>
      )}
    </View>
  );
}
export function TaskCard({
  task,
  compact = false,
  onOpen,
}: {
  task: AgentTask;
  compact?: boolean;
  onOpen?: () => void;
}) {
  const { open } = useWorkspace();
  const done = task.plan.filter((step) => step.status === "succeeded").length;
  const next = task.plan.find((step) => ["running", "waiting"].includes(step.status));
  const waiting = ["waiting_input", "waiting_approval"].includes(task.status);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开任务：${task.title}`}
      onPress={() => {
        onOpen?.();
        open({ type: "task", taskId: task.id });
      }}
    >
      <Card
        style={{
          padding: compact ? 15 : 20,
          gap: 11,
          borderRadius: 22,
          backgroundColor: "#F0F1F2",
        }}
      >
        <View style={[s.row, { gap: 10 }]}>
          <View
            style={[
              s.iconBox,
              { width: 34, height: 34, backgroundColor: waiting ? colors.orange : colors.sky },
            ]}
          >
            <ListChecks size={18} color={colors.blueDark} />
          </View>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={s.heading}>{task.title}</Text>
            <Text style={s.small}>
              {statusLabel(task.status)}
              {task.plan.length ? ` · ${done}/${task.plan.length} 个步骤` : ""}
              {task.originThreadId ? " · 来自会话" : " · 工作区任务"}
            </Text>
          </View>
          <ChevronRight size={17} color={colors.muted} />
        </View>
        {!!task.plan.length && (
          <View style={{ height: 4, backgroundColor: colors.line, borderRadius: 4 }}>
            <View
              style={{
                height: 4,
                width: `${Math.round((done / task.plan.length) * 100)}%`,
                backgroundColor: "#6AAEE0",
                borderRadius: 4,
              }}
            />
          </View>
        )}
        {(task.question || task.result || task.error || next?.title) && (
          <Text numberOfLines={compact ? 2 : 4} style={s.muted}>
            {task.question ||
              localizeError(task.error) ||
              resultSummary(task.result || next?.title || "")}
          </Text>
        )}
        {waiting && (
          <Text style={[s.small, { color: colors.blueDark, fontWeight: "600" }]}>
            {task.status === "waiting_approval" ? "需要审批" : "需要你的输入"}
          </Text>
        )}
      </Card>
    </Pressable>
  );
}
export function ChatWork() {
  const { data } = useAgentWorkspace();
  const tasks = [...(data?.tasks || [])]
    .filter(activeTask)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 2);
  if (!tasks.length) return null;
  return (
    <View style={{ gap: 10 }}>
      {tasks.map((task) => (
        <TaskCard task={task} key={task.id} compact />
      ))}
    </View>
  );
}
export function AgentActivityScreen() {
  const { data } = useAgentWorkspace();
  const [filter, setFilter] = useState("全部");
  const tasks = [...(data?.tasks || [])]
    .filter(
      (task) => filter === "全部" || (filter === "进行中" ? activeTask(task) : !activeTask(task)),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <View style={{ gap: 20 }}>
      <AgentStatus />
      <View style={[s.row, { gap: 8 }]}>
        {["全部", "进行中", "已结束"].map((item) => (
          <Button key={item} small primary={filter === item} onPress={() => setFilter(item)}>
            {item}
          </Button>
        ))}
      </View>
      {tasks.map((task) => (
        <TaskCard key={task.id} task={task} />
      ))}
      {!tasks.length && (
        <Empty
          icon={ListChecks}
          title="这里放长期任务"
          detail="在对话中委派任务，计划、进度和结果都会保留在这里。"
        />
      )}
      <SectionHeading title="审批与回执" />
      <ActivityScreen />
    </View>
  );
}
export function EvidenceList({ items }: { items: Evidence[] }) {
  const { workspace, open } = useWorkspace();
  const [error, setError] = useState("");
  return (
    <View style={{ gap: 10 }}>
      {items.map((item) => (
        <View
          key={item.id}
          style={{ borderLeftWidth: 2, borderLeftColor: colors.blue, paddingLeft: 12, gap: 4 }}
        >
          <Text style={[s.small, { color: colors.text, fontWeight: "600" }]}>{item.title}</Text>
          <Text selectable style={s.small}>
            {item.excerpt}
          </Text>
          {item.url && /^https?:\/\//i.test(item.url) && (
            <Button
              small
              onPress={() =>
                void Linking.openURL(item.url || "").catch((e) => setError(errorText(e)))
              }
            >
              打开来源
            </Button>
          )}
          {item.kind === "mail" && workspace.mail.some((mail) => mail.id === item.id) && (
            <Button
              small
              onPress={() => {
                const mail = workspace.mail.find((m) => m.id === item.id);
                if (mail) open({ type: "mail", mail });
              }}
            >
              查看邮件
            </Button>
          )}
          {item.kind === "file" && workspace.files.some((file) => file.id === item.id) && (
            <Button
              small
              onPress={() => {
                const file = workspace.files.find((f) => f.id === item.id);
                if (file) open({ type: "file", file });
              }}
            >
              查看文件
            </Button>
          )}
        </View>
      ))}
      <ErrorNotice error={error} />
    </View>
  );
}
export function TaskDetail({ taskId }: { taskId: string }) {
  const { api, workspace, close, open, refresh: refreshWorkspace } = useWorkspace();
  const { data, mutate } = useAgentWorkspace();
  const [detail, setDetail] = useState<{
    task: AgentTask;
    events: RunEvent[];
    artifacts: AgentArtifact[];
    files: Artifact[];
    browsers: BrowserSession[];
  }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const [fieldJson, setFieldJson] = useState("");
  const [showFieldJson, setShowFieldJson] = useState(false);
  const [fields, setFields] = useState<Record<string, string | boolean>>({});
  const [availableAgents, setAvailableAgents] = useState<string[]>([]);
  const task = data?.tasks.find((item) => item.id === taskId) || detail?.task;
  const linkedGoal = data?.goals.find((goal) => goal.id === task?.goalId);
  const milestone = linkedGoal?.milestones.find((item) => item.id === task?.milestoneId);
  useEffect(() => {
    let active = true;
    void api
      .request<{ agentIds: string[] }>("/api/platform/agents")
      .then((result) => {
        if (active) setAvailableAgents(result.agentIds);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api]);
  useEffect(() => {
    let active = true;
    void api
      .request<{
        task: AgentTask;
        events: RunEvent[];
        artifacts: AgentArtifact[];
        files: Artifact[];
        browsers: BrowserSession[];
      }>(`/api/agent/tasks/${taskId}`)
      .then((result) => {
        if (active) {
          setDetail(result);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [api, taskId, task?.updatedAt]);
  async function act(path: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await mutate(`/tasks/${taskId}/${path}`, body);
      if (path === "input") {
        setAnswer("");
        setFields({});
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function submitInput() {
    try {
      let parsed: Record<string, string | boolean> = fields;
      if (fieldJson.trim()) {
        const raw: unknown = JSON.parse(fieldJson);
        if (
          !raw ||
          typeof raw !== "object" ||
          Array.isArray(raw) ||
          Object.values(raw).some(
            (value) => typeof value !== "string" && typeof value !== "boolean",
          )
        )
          throw new Error("表单字段必须是包含文本或 true/false 值的 JSON 对象。");
        parsed = raw as Record<string, string | boolean>;
      }
      await act("input", {
        answer: answer.trim() || "已提供所需字段。",
        fields: parsed,
      });
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function review() {
    setBusy(true);
    setError("");
    try {
      await refreshWorkspace();
      const snapshot = await api.request<typeof workspace>("/api/workspace");
      const action = snapshot.actions.find((item) => item.id === task?.actionId);
      if (!action) throw new Error("审批暂不可用，请刷新后重试。");
      open({ type: "review", action });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const missing = Array.isArray(task?.state.missingFields) ? task.state.missingFields : [];
  const fieldNames = missing
    .map((field) =>
      typeof field === "string"
        ? field
        : typeof field === "object" && field && "name" in field
          ? String(field.name)
          : "",
    )
    .filter(Boolean);
  return (
    <Sheet
      title={task?.title || "任务"}
      subtitle={
        task ? `${statusLabel(task.status)} · ${stamp(task.updatedAt)}` : "正在加载已保存进度…"
      }
      onClose={close}
    >
      <ErrorNotice error={error} />
      {!task ? (
        <ActivityIndicator color={colors.blueDark} />
      ) : (
        <DynamicContent style={{ gap: 20 }}>
          <Text selectable style={s.text}>
            {task.prompt}
          </Text>
          {availableAgents.length > 1 && (
            <Card style={{ gap: 8 }}>
              <Text style={s.heading}>执行电脑</Text>
              <Text selectable style={s.text}>
                {task.agentId ?? "default"}
              </Text>
              {["queued", "paused", "waiting_input"].includes(task.status) &&
              ["agent", "plan"].includes(task.kind) ? (
                <>
                  <Text style={s.muted}>任务进度随交接保留，工作区文件留在原电脑。</Text>
                  <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                    {availableAgents
                      .filter((id) => id !== (task.agentId ?? "default"))
                      .map((id) => (
                        <Button
                          key={id}
                          small
                          disabled={busy}
                          onPress={() =>
                            void act("handoff", {
                              toAgentId: id,
                              expectedAgentId: task.agentId ?? "default",
                              expectedAssignmentVersion: task.assignmentVersion ?? 0,
                            })
                          }
                        >
                          {`交接给 ${id}`}
                        </Button>
                      ))}
                  </View>
                </>
              ) : null}
            </Card>
          )}
          {task.milestoneId && data && (
            <Text style={s.muted}>
              {milestone?.title
                ? milestone.done
                  ? `已完成阶段 · ${milestone.title}`
                  : task.recoveryVersion
                    ? `待核对阶段 · ${milestone.title}`
                    : `里程碑：${milestone.title}。完成状态需要在目标中手动更新。`
                : "关联里程碑已不可用，但任务和结果仍然可以查看。"}
            </Text>
          )}
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            {["queued", "running", "scheduled", "waiting_input", "waiting_approval"].includes(
              task.status,
            ) && (
              <Button
                small
                icon={Pause}
                busy={busy}
                onPress={() => void act("control", { action: "pause" })}
              >
                暂停
              </Button>
            )}
            {task.status === "paused" && (
              <Button
                small
                icon={Play}
                busy={busy}
                onPress={() => void act("control", { action: "resume" })}
              >
                继续
              </Button>
            )}
            {task.status === "failed" && (
              <Button
                small
                icon={RefreshCw}
                busy={busy}
                onPress={() => void act("control", { action: "retry" })}
              >
                重试任务
              </Button>
            )}
            {activeTask(task) && (
              <Button
                small
                danger
                icon={X}
                busy={busy}
                onPress={() => void act("control", { action: "cancel" })}
              >
                取消任务
              </Button>
            )}
          </View>
          {task.status === "waiting_approval" && (
            <Card style={{ backgroundColor: colors.lavender, gap: 12 }}>
              <Text style={s.heading}>等待你的审批</Text>
              <Text style={s.muted}>执行前请核对具体动作和账号。</Text>
              <Button primary busy={busy} onPress={() => void review()}>
                审批动作
              </Button>
            </Card>
          )}
          {task.status === "waiting_input" && (
            <Card style={{ backgroundColor: colors.sky, gap: 10 }}>
              <Text style={s.heading}>{task.question || "还需要你补充一项信息"}</Text>
              {fieldNames.map((name) =>
                missing.some(
                  (f) => typeof f === "object" && f && f.name === name && f.type === "checkbox",
                ) ? (
                  <CheckRow
                    key={name}
                    label={name.replace(/_/g, " ")}
                    checked={Boolean(fields[name])}
                    onPress={() => setFields((current) => ({ ...current, [name]: !current[name] }))}
                  />
                ) : (
                  <Field
                    key={name}
                    label={name.replace(/_/g, " ")}
                    value={String(fields[name] ?? "")}
                    onChangeText={(value) =>
                      setFields((current) => ({ ...current, [name]: value }))
                    }
                  />
                ),
              )}
              {!fieldNames.length && (
                <Field
                  label="你的回答"
                  value={answer}
                  onChangeText={setAnswer}
                  multiline
                  placeholder="补充缺少的信息…"
                />
              )}
              {task.kind === "document" && !fieldNames.length && (
                <>
                  <Button small onPress={() => setShowFieldJson(!showFieldJson)}>
                    表单字段值
                  </Button>
                  {showFieldJson && (
                    <Field
                      label="字段（JSON：字段名对应值）"
                      value={fieldJson}
                      onChangeText={setFieldJson}
                      multiline
                      autoCapitalize="none"
                      placeholder={'{"姓名":"你的名字","同意":true}'}
                    />
                  )}
                </>
              )}
              <Button
                primary
                busy={busy}
                disabled={!answer.trim() && !Object.keys(fields).length && !fieldJson.trim()}
                onPress={() => void submitInput()}
              >
                继续任务
              </Button>
            </Card>
          )}
          {!!task.plan.length && (
            <Card style={{ gap: 15 }}>
              <Text style={s.heading}>执行计划</Text>
              {task.plan.map((step, index) => (
                <View key={step.id} style={[s.row, { gap: 10, alignItems: "flex-start" }]}>
                  <Text
                    style={[
                      s.text,
                      { color: step.status === "succeeded" ? colors.blueDark : colors.muted },
                    ]}
                  >
                    {step.status === "succeeded" ? "✓" : `${index + 1}.`}
                  </Text>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={s.text}>{step.title}</Text>
                    <Text style={s.small}>
                      {statusLabel(step.status)}
                      {step.detail ? ` · ${step.detail}` : ""}
                    </Text>
                  </View>
                </View>
              ))}
            </Card>
          )}
          {!!task.result && (
            <Card style={{ backgroundColor: colors.green }}>
              <Text selectable style={s.text}>
                {resultSummary(task.result)}
              </Text>
              {task.status === "succeeded" &&
                task.recoveryVersion &&
                milestone &&
                !milestone.done &&
                (linkedGoal?.review?.version === task.recoveryVersion &&
                linkedGoal.review.phase === "behind" ? (
                  <View style={{ gap: 8, marginTop: 12 }}>
                    <Text style={s.small}>
                      确认后只更新「{milestone.title}」的进度，总截止日保持不变。
                    </Text>
                    <Button
                      primary
                      busy={busy}
                      onPress={() => void act("confirm-milestone", { confirm: true })}
                    >
                      确认本阶段已完成
                    </Button>
                  </View>
                ) : (
                  <Text style={s.muted}>计划已变化，请按当前目标重新核对结果。</Text>
                ))}
            </Card>
          )}
          <ErrorNotice error={task.error ?? undefined} />
          {detail?.browsers?.map((browser) => (
            <Card key={browser.id} style={{ gap: 10 }}>
              <Text style={s.heading}>{browser.title || "Agent 浏览器"}</Text>
              <Text style={s.small}>{browser.url}</Text>
              {browser.status === "active" && browser.previewUrl && (
                <Image
                  accessibilityLabel="Agent 浏览器预览"
                  source={{ uri: api.url(browser.previewUrl) }}
                  style={{ width: "100%", aspectRatio: 1.6, borderRadius: 12 }}
                />
              )}
              <Button
                small
                busy={busy}
                onPress={() => {
                  setBusy(true);
                  void (async () => {
                    try {
                      if (["running", "scheduled", "queued"].includes(task.status))
                        await mutate(`/tasks/${taskId}/control`, { action: "pause" });
                      open({ type: "browser", browser });
                    } catch (error) {
                      setError(errorText(error));
                    } finally {
                      setBusy(false);
                    }
                  })();
                }}
              >
                {["running", "scheduled", "queued"].includes(task.status)
                  ? "暂停任务并打开浏览器"
                  : "打开浏览器"}
              </Button>
            </Card>
          ))}
          {detail?.files?.map((file) => (
            <LinkRow
              key={file.id}
              title={file.name}
              detail={`${file.pageCount} 页 · PDF`}
              icon={FileText}
              onPress={() => open({ type: "file", file })}
            />
          ))}
          {(
            data?.artifacts.filter((artifact) => artifact.taskId === taskId) ||
            detail?.artifacts ||
            []
          ).map((artifact) => (
            <ArtifactCard key={artifact.id} artifact={artifact} />
          ))}
          {!!task.evidence.length && (
            <View style={{ gap: 14 }}>
              <Text style={s.heading}>来源</Text>
              <EvidenceList items={task.evidence} />
            </View>
          )}
          <Text style={s.heading}>时间线</Text>
          {detail?.events.map((event) => (
            <View
              key={event.id}
              style={{ gap: 4, paddingLeft: 14, borderLeftWidth: 2, borderLeftColor: colors.line }}
            >
              <Text style={s.small}>
                {stamp(event.date)} · {statusLabel(event.kind)}
              </Text>
              <Text style={s.text}>{localizeRunEventText(event.kind, event.title)}</Text>
              <Text selectable style={s.muted}>
                {localizeRunEventText(event.kind, event.detail)}
              </Text>
            </View>
          ))}
          {!detail?.events.length && <Text style={s.muted}>执行器会在这里记录每个步骤。</Text>}
        </DynamicContent>
      )}
    </Sheet>
  );
}
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function display(value: unknown): string {
  return typeof value === "string"
    ? value
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : value === null
        ? "—"
        : JSON.stringify(value, null, 2) || "";
}
export function ArtifactCard({ artifact }: { artifact: AgentArtifact }) {
  const [expanded, setExpanded] = useState(false);
  if (artifact.kind === "finance") return <FinanceArtifact artifact={artifact} />;
  const rows = Object.entries(artifact.data);
  return (
    <Card style={{ gap: 13, backgroundColor: colors.card }}>
      <View style={s.between}>
        <Text style={s.heading}>{artifact.title}</Text>
        <Chip>{statusLabel(artifact.kind)}</Chip>
      </View>
      <Text selectable style={s.muted}>
        {artifact.summary}
      </Text>
      {(expanded ? rows : rows.slice(0, 4)).map(([key, value]) => (
        <View key={key} style={{ gap: 6 }}>
          <Text style={s.label}>{key.replace(/_/g, " ")}</Text>
          {Array.isArray(value) ? (
            value.slice(0, expanded ? 100 : 5).map((item) => {
              const row = record(item);
              return (
                <View
                  key={`${key}-${display(row?.id ?? item)}`}
                  style={{
                    paddingVertical: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.line,
                  }}
                >
                  <Text selectable style={s.text}>
                    {row
                      ? Object.entries(row)
                          .map(([name, val]) => `${name}: ${display(val)}`)
                          .join(" · ")
                      : display(item)}
                  </Text>
                </View>
              );
            })
          ) : record(value) ? (
            Object.entries(record(value) || {}).map(([name, val]) => (
              <View key={name} style={s.between}>
                <Text style={s.muted}>{name}</Text>
                <Text selectable style={s.text}>
                  {display(val)}
                </Text>
              </View>
            ))
          ) : (
            <Text selectable style={[s.text, { fontSize: typeof value === "number" ? 24 : 14 }]}>
              {display(value)}
            </Text>
          )}
        </View>
      ))}
      <Button small onPress={() => setExpanded(!expanded)}>
        {expanded ? "收起摘要" : "查看完整结果"}
      </Button>
    </Card>
  );
}
function FinanceArtifact({ artifact }: { artifact: AgentArtifact }) {
  const [details, setDetails] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { mutate } = useAgentWorkspace();
  const [goalTitle, setGoalTitle] = useState("");
  const [goalSaved, setGoalSaved] = useState(false);
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState("");
  const saveGoal = async () => {
    setGoalBusy(true);
    setGoalError("");
    try {
      await mutate("/goals", {
        title: goalTitle.trim(),
        category: "财务",
        description: `Inspired by ${artifact.title}: ${artifact.summary}`,
        milestones: ["确定储蓄目标", "每周检查支出"],
      });
      setGoalSaved(true);
    } catch (error) {
      setGoalError(errorText(error));
    } finally {
      setGoalBusy(false);
    }
  };
  const amount = (value: unknown) =>
    Number(value ?? 0).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  const categories = Array.isArray(artifact.data.categories) ? artifact.data.categories : [];
  const transactions = Array.isArray(artifact.data.transactions) ? artifact.data.transactions : [];
  const spending = Number(artifact.data.spending) || 1;
  const period = record(artifact.data.period);
  return (
    <Card
      style={{ gap: 12, padding: 10, backgroundColor: "#EEEEF0", maxWidth: 440, width: "100%" }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`财务概览：${artifact.title}`}
        accessibilityState={{ expanded: details }}
        onPress={() => setDetails(!details)}
      >
        <View
          style={{
            minHeight: 200,
            borderRadius: 16,
            overflow: "hidden",
            backgroundColor: "#080B10",
            padding: 20,
          }}
        >
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 142 }}>
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id="finance" x1="0" y1="0" x2="0.5" y2="1">
                  <Stop offset="0" stopColor="#281066" />
                  <Stop offset="0.5" stopColor="#163BBF" />
                  <Stop offset="1" stopColor="#148CE8" />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill="url(#finance)" />
            </Svg>
          </View>
          <Text style={{ color: "#D4DCFC", fontSize: 11, lineHeight: 18, marginBottom: 20 }}>
            Read from your imported transactions.{"\n"}
            {String(period?.from ?? "")} — {String(period?.to ?? "")}
            {"\n"}
            {transactions.length} transactions, categorized and summarized.
          </Text>
          <View style={[s.row, { gap: 7 }]}>
            {(
              [
                ["收入", "income"],
                ["支出", "spending"],
                ["结余", "saved"],
              ] as const
            ).map(([label, key]) => (
              <View
                key={key}
                style={{ flex: 1, padding: 11, borderRadius: 12, backgroundColor: "#1D2025" }}
              >
                <Text style={{ color: "#A4A7AD", fontSize: 9 }}>{label}</Text>
                <Text
                  selectable
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.65}
                  style={{
                    fontSize: 17,
                    fontWeight: "600",
                    color: key === "saved" ? "#58D3AE" : "#FFF",
                    marginTop: 5,
                  }}
                >
                  {amount(artifact.data[key])}
                </Text>
                <Text style={{ color: "#7E8289", fontSize: 8, marginTop: 4 }}>原始币种</Text>
              </View>
            ))}
          </View>
        </View>
        <View style={[s.row, { gap: 11, paddingHorizontal: 8, paddingTop: 13, paddingBottom: 4 }]}>
          <Text style={{ fontSize: 25 }}>💸</Text>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[s.text, { fontWeight: "600" }]}>财务概览</Text>
            <Text style={s.small}>查看支出、储蓄与下一步计划。</Text>
          </View>
          <ChevronRight size={17} color={colors.muted} />
        </View>
      </Pressable>
      {details && (
        <View style={{ gap: 16, padding: 10 }}>
          <Text style={s.label}>支出分布</Text>
          {categories.map((category) => {
            const row = record(category);
            if (!row) return null;
            return (
              <View key={String(row.name)} style={{ gap: 8 }}>
                <View style={s.between}>
                  <Text style={s.text}>{String(row.name)}</Text>
                  <Text style={s.text}>{amount(row.amount)}</Text>
                </View>
                <View style={{ height: 7, backgroundColor: "#DFE8EB", borderRadius: 8 }}>
                  <View
                    style={{
                      width: `${Math.min(100, (Number(row.amount) / spending) * 100)}%`,
                      height: 7,
                      backgroundColor: colors.blueDark,
                      borderRadius: 8,
                    }}
                  />
                </View>
              </View>
            );
          })}
          <Text style={s.small}>金额沿用来源货币；汇总范围仅包含已导入日期。</Text>
          {goalSaved ? (
            <Text style={s.text}>储蓄目标已保存。</Text>
          ) : (
            <View style={{ gap: 10 }}>
              <Field
                label="转换为储蓄目标"
                value={goalTitle}
                onChangeText={setGoalTitle}
                placeholder="你为什么想存钱？"
              />
              <ErrorNotice error={goalError} />
              <Button
                small
                busy={goalBusy}
                disabled={!goalTitle.trim()}
                onPress={() => void saveGoal()}
              >
                创建储蓄目标
              </Button>
            </View>
          )}
          <Button small onPress={() => setExpanded(!expanded)}>
            {expanded ? "收起交易" : "查看交易"}
          </Button>
          {expanded &&
            transactions.slice(0, 100).map((transaction) => {
              const row = record(transaction);
              return row ? (
                <View key={String(row.id ?? display(row))} style={s.between}>
                  <View style={{ flex: 1 }}>
                    <Text style={s.text}>{String(row.description)}</Text>
                    <Text style={s.small}>
                      {String(row.date)} · {String(row.category)}
                    </Text>
                  </View>
                  <Text style={s.text}>{amount(row.amount)}</Text>
                </View>
              ) : null;
            })}
          {expanded && transactions.length > 100 && (
            <Text style={s.small}>仅显示前 100 条交易，合计仍包含全部记录。</Text>
          )}
        </View>
      )}
    </Card>
  );
}
export function DelegateSheet({ goalId, milestoneId }: { goalId?: string; milestoneId?: string }) {
  const { workspace, close, open } = useWorkspace();
  const { data, delegate } = useAgentWorkspace();
  const goal = data?.goals.find((item) => item.id === goalId);
  const milestone = goal?.milestones.find((item) => item.id === milestoneId);
  const submission = useRef<{ input: string; id: string } | null>(null);
  const submitting = useRef(false);
  const [kind, setKind] = useState<AgentTask["kind"]>("plan");
  const [title] = useState(milestone?.title);
  const [prompt, setPrompt] = useState(
    milestone && goal
      ? `协助完成这个里程碑：${milestone.title}\n目标：${goal.title}\n${goal.description}`
      : "",
  );
  const [messageId, setMessageId] = useState("");
  const [csv, setCsv] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const input = {
        title,
        prompt: prompt.trim(),
        kind,
        goalId,
        milestoneId,
        input: kind === "finance" ? { csv } : kind === "document" ? { messageId } : {},
      };
      const serialized = JSON.stringify(input);
      if (submission.current?.input !== serialized)
        submission.current = {
          input: serialized,
          id: `delegate-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        };
      const task = await delegate(input, submission.current.id);
      open({ type: "task", taskId: task.id });
    } catch (e) {
      setError(errorText(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <Sheet title="委派一项结果" subtitle="MyMuse 会保存计划，并在服务端持续执行。" onClose={close}>
      {milestoneId && (
        <Text style={[s.muted, { marginBottom: 16 }]}>
          {milestone
            ? `${goal?.title} · ${milestone.title}。结果满意后可将该里程碑标记为完成。`
            : "关联里程碑已不可用。"}
        </Text>
      )}
      <View style={[s.row, { flexWrap: "wrap", gap: 8, marginBottom: 20 }]}>
        {(["plan", "document", "finance", "agent"] as const).map((item) => (
          <Button small primary={kind === item} key={item} onPress={() => setKind(item)}>
            {item === "agent" ? "通用任务" : statusLabel(item)}
          </Button>
        ))}
      </View>
      <Field
        label="你希望完成什么？"
        value={prompt}
        onChangeText={setPrompt}
        multiline
        placeholder={
          kind === "document"
            ? "填写附加表单并准备一份回复供我审批"
            : kind === "finance"
              ? "总结我的支出并提出储蓄计划"
              : "为这一周制定一份可执行的计划"
        }
      />
      {kind === "document" && (
        <View style={{ gap: 8, marginBottom: 18 }}>
          <Text style={s.heading}>选择带 PDF 的邮件</Text>
          {workspace.mail
            .filter((mail) => mail.attachments.length)
            .map((mail) => (
              <CheckRow
                key={mail.id}
                checked={mail.id === messageId}
                label={`${mail.subject} · ${mail.sender}`}
                onPress={() => setMessageId(mail.id)}
              />
            ))}
          {!workspace.mail.some((mail) => mail.attachments.length) && (
            <Text style={s.muted}>请先连接邮箱，再选择带有 PDF 附件的邮件。</Text>
          )}
        </View>
      )}
      {kind === "finance" && (
        <>
          <Field
            label="交易 CSV"
            value={csv}
            onChangeText={setCsv}
            multiline
            autoCapitalize="none"
            placeholder={"date,description,amount,category\n2026-09-01,Groceries,54.20,Food"}
          />
          {workspace.mode === "sample" && (
            <Button
              onPress={() =>
                setCsv(
                  "date,description,amount,category\n2026-09-01,Salary,-4200,Income\n2026-09-02,Groceries,84.50,Food\n2026-09-03,Subscription,19.99,Subscriptions\n2026-09-04,Coffee,6.50,Food",
                )
              }
            >
              使用示例交易
            </Button>
          )}
          <Text style={[s.small, { marginVertical: 12 }]}>
            正数金额表示支出，负数表示收入。这里只处理导入的数据，不会连接银行。
          </Text>
        </>
      )}
      {kind === "agent" && !workspace.runtime.configured && (
        <Text style={[s.muted, { marginBottom: 16 }]}>
          通用任务和计划需要配置真实模型。文档任务、网页监控和支出摘要可使用引导流程。
        </Text>
      )}
      <ErrorNotice error={error} />
      <Button
        primary
        busy={busy}
        disabled={
          Boolean(milestoneId && !milestone) ||
          !prompt.trim() ||
          (kind === "document" && !messageId) ||
          (kind === "finance" && !csv.trim())
        }
        onPress={() => void submit()}
      >
        委派任务
      </Button>
    </Sheet>
  );
}
export function IdeasScreen() {
  const { data, mutate } = useAgentWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function refreshIdeas() {
    setBusy(true);
    setError("");
    try {
      await mutate("/ideas/refresh", {});
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const ideas = data?.ideas.filter((idea) => idea.status === "new") || [];
  return (
    <View style={{ gap: 20 }}>
      <AgentStatus />
      <View style={s.between}>
        <Text style={s.small}>根据已连接来源生成</Text>
        <Button small icon={RefreshCw} busy={busy} onPress={() => void refreshIdeas()}>
          查找建议
        </Button>
      </View>
      <ErrorNotice error={error} />
      {ideas.map((idea) => (
        <IdeaCard key={idea.id} idea={idea} />
      ))}
      {!ideas.length && (
        <Empty
          icon={Lightbulb}
          title="发现值得做的下一步"
          detail="从已授权来源中寻找建议，每条都会附带依据。"
        />
      )}
      {(data?.ideas || [])
        .filter((idea) => idea.status === "accepted")
        .map((idea) => (
          <Card key={idea.id} style={{ gap: 7 }}>
            <Text style={s.heading}>{idea.title}</Text>
            <Chip tint={colors.green}>已开始</Chip>
            {!!idea.taskId && <TaskLink taskId={idea.taskId} />}
          </Card>
        ))}
    </View>
  );
}
function TaskLink({ taskId, onOpen }: { taskId: string; onOpen?: () => void }) {
  const { open } = useWorkspace();
  return (
    <Button
      small
      icon={ArrowRight}
      onPress={() => {
        onOpen?.();
        open({ type: "task", taskId });
      }}
    >
      查看任务
    </Button>
  );
}
function IdeaCard({ idea }: { idea: Idea }) {
  const { mutate } = useAgentWorkspace();
  const { open } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [prompt, setPrompt] = useState(idea.prompt);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function act(action: "accept" | "dismiss") {
    setBusy(true);
    setError("");
    try {
      const result = await mutate<Idea>(`/ideas/${idea.id}`, { action, prompt });
      if (result.taskId && action === "accept") open({ type: "task", taskId: result.taskId });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ paddingVertical: 18, borderBottomWidth: 1, borderBottomColor: colors.line }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看建议：${idea.title}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={{ flexDirection: "row", gap: 14 }}
      >
        <Text style={{ fontSize: 27, width: 34, paddingTop: 3 }}>
          {/document|permission|form/i.test(idea.title)
            ? "📋"
            : /money|spend|saving/i.test(idea.title)
              ? "💸"
              : /goal|plan|training/i.test(idea.title)
                ? "👟"
                : /dinner|table/i.test(idea.title)
                  ? "🍽️"
                  : "💡"}
        </Text>
        <View style={{ flex: 1, gap: 5 }}>
          <Text style={[s.heading, { fontSize: 16, lineHeight: 23 }]}>{idea.title}</Text>
          <Text style={s.muted}>{idea.reason}</Text>
        </View>
      </Pressable>
      {expanded && (
        <View style={{ gap: 15, marginTop: 18, paddingLeft: 48 }}>
          <EvidenceList items={idea.evidence} />
          {editing && (
            <Field label="希望 MyMuse 做什么？" value={prompt} onChangeText={setPrompt} multiline />
          )}
          <ErrorNotice error={error} />
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            <Button
              primary
              busy={busy}
              disabled={!prompt.trim()}
              onPress={() => void act("accept")}
            >
              开始这项工作
            </Button>
            <Button disabled={busy} onPress={() => setEditing(!editing)}>
              {editing ? "保存修改" : "编辑"}
            </Button>
            <Button disabled={busy} onPress={() => void act("dismiss")}>
              忽略
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}
function Coordination({ goals }: { goals: Goal[] }) {
  const { api, notify } = useWorkspace();
  const { mutate } = useAgentWorkspace();
  const [draft, setDraft] = useState<GoalCoordination>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  async function run() {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      if (draft) {
        await mutate("/planning/confirm", { version: draft.version });
        setDraft(undefined);
        notify("已更新各目标的阶段时间");
      } else setDraft(await api.request<GoalCoordination>("/api/agent/planning/preview", {}));
    } catch (e) {
      setDraft(undefined);
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 10 }}>
      <Text style={s.muted}>
        协调未过期的日历计划。优先安排重要目标，保留进行中或受个人状态限制的计划。只读主日历，不修改会议。
      </Text>
      {draft && (
        <View accessibilityLiveRegion="polite" style={{ gap: 12 }}>
          <Text style={s.heading}>
            {draft.deadlineFirst ? "为避免逾期，按截止日优先" : "按重要性优先"} · 北京时间
          </Text>
          {draft.fixed.map(({ title, id }) => (
            <Text key={id} style={s.muted}>
              暂不调整 · {title}
            </Text>
          ))}
          {draft.entries.map((entry) => {
            const g = goals.find((v) => v.id === entry.id);
            return (
              <View key={entry.id} style={{ gap: 5 }}>
                <Text style={s.heading}>
                  {entry.important ? "重要 · " : ""}
                  {entry.title}
                </Text>
                <Text style={s.small}>截止 {entry.schedule.target}</Text>
                {entry.schedule.plan.slots.map((slot) => {
                  const old = g?.schedule?.plan?.slots.find((p) => p.id === slot.id);
                  return (
                    <View key={slot.id} style={{ gap: 3 }}>
                      <Text style={s.text}>
                        {g?.milestones.find((m) => m.id === slot.id)?.title}
                      </Text>
                      {old && old.start !== slot.start && (
                        <Text style={s.small}>原定 {slotText(old)}</Text>
                      )}
                      <Text style={s.muted}>
                        {old?.start === slot.start ? "保留" : "拟定"} {slotText(slot)}
                      </Text>
                    </View>
                  );
                })}
              </View>
            );
          })}
          <Text style={s.small}>确认会同时更新以上计划，已有委派审批可能失效。</Text>
        </View>
      )}
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button primary small busy={busy} onPress={() => void run()}>
          {draft ? "确认全部排期" : "预览协调排期"}
        </Button>
        {draft && (
          <Button small disabled={busy} onPress={() => setDraft(undefined)}>
            取消
          </Button>
        )}
      </View>
    </View>
  );
}

export function GoalsScreen() {
  const { workspace } = useWorkspace();
  const { data } = useAgentWorkspace();
  const [adding, setAdding] = useState<string>();
  const [selectedGoal, setSelectedGoal] = useState<string>();
  const [selectedMonitor, setSelectedMonitor] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const goals = data?.goals ?? [];
  const conflicts = goalConflicts(goals, workspace.events, Date.now());
  const first = (g: Goal) => conflicts.get(g.id)?.[0].slot.start ?? "~";
  const ordered = [...goals].sort((a, b) =>
    first(a) < first(b)
      ? -1
      : first(a) > first(b)
        ? 1
        : Number(!!b.important) - Number(!!a.important),
  );
  const goal = goals.find((item) => item.id === selectedGoal);
  const monitor = data?.monitors.find((item) => item.id === selectedMonitor);
  const monitors = data?.monitors || [];
  return (
    <View style={{ gap: 22 }}>
      <AgentStatus />
      <View style={{ gap: 8 }}>
        <View style={[s.between, { marginBottom: 5 }]}>
          <View style={[s.row, { gap: 10 }]}>
            <View
              style={{
                width: 16,
                height: 16,
                borderRadius: 8,
                borderWidth: 5,
                borderColor: "#D9F1E2",
                backgroundColor: "#24A46B",
              }}
            />
            <Text style={[s.heading, { color: "#189A58" }]}>网页监控</Text>
          </View>
          <Button small icon={Plus} onPress={() => setAdding("Tracking")}>
            新建监控
          </Button>
        </View>
        {(showAll ? monitors : monitors.slice(0, 3)).map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={`打开监控：${item.title}`}
            onPress={() => setSelectedMonitor(item.id)}
            style={[s.row, { gap: 12, paddingVertical: 13 }]}
          >
            <Square size={21} color="#A7AAAC" />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={s.text}>{item.title}</Text>
              <Text numberOfLines={1} style={s.muted}>
                {item.status === "active"
                  ? `每 ${item.intervalMinutes} 分钟检查一次`
                  : statusLabel(item.status)}
              </Text>
            </View>
            <ChevronRight size={18} color="#A3A6A8" />
          </Pressable>
        ))}
        {!monitors.length && (
          <Text style={[s.muted, { paddingVertical: 10 }]}>
            可以监控价格、库存、预约状态或你关注的网页。
          </Text>
        )}
        {monitors.length > 3 && (
          <Button small onPress={() => setShowAll(!showAll)}>
            {showAll ? "收起" : `再显示 ${monitors.length - 3} 个`}
          </Button>
        )}
      </View>
      <View style={{ height: 1, backgroundColor: colors.line }} />
      <View style={{ gap: 8 }}>
        <View style={[s.row, { gap: 10, marginBottom: 5 }]}>
          <View
            style={{
              width: 16,
              height: 16,
              borderRadius: 8,
              borderWidth: 5,
              borderColor: "#D7E9FA",
              backgroundColor: "#3D9BDE",
            }}
          />
          <Text style={[s.heading, { color: colors.blueDark }]}>目标</Text>
        </View>
        {goals.some(
          (g) => g.status === "active" && g.schedule?.plan && g.milestones.some((m) => !m.done),
        ) && <Coordination goals={goals} />}
        {ordered.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={`打开目标：${item.title}${conflicts.has(item.id) ? "，排期有冲突" : ""}`}
            onPress={() => setSelectedGoal(item.id)}
            style={[s.row, { gap: 12, paddingVertical: 13 }]}
          >
            <Square
              size={21}
              color="#A7AAAC"
              fill={item.status === "completed" ? colors.green : "transparent"}
            />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={s.text}>
                {item.important ? "重要 · " : ""}
                {item.title}
              </Text>
              <Text numberOfLines={2} style={s.muted}>
                {item.description || statusLabel(item.status)}
              </Text>
              {conflicts.has(item.id) && (
                <Text style={{ color: colors.danger }}>
                  {conflicts.get(item.id)?.length} 个阶段时间冲突
                </Text>
              )}
            </View>
            <ChevronRight size={18} color="#A3A6A8" />
          </Pressable>
        ))}
        {!data?.goals.length && (
          <Text style={[s.muted, { paddingVertical: 10 }]}>长期计划可以从一个小步骤开始。</Text>
        )}
      </View>
      <View style={{ height: 1, backgroundColor: colors.line }} />
      <Text style={s.heading}>创建目标</Text>
      {[
        { name: "健康", icon: Heart },
        { name: "关系", icon: Users },
        { name: "财务", icon: CircleDollarSign },
        { name: "其他", icon: Target },
      ].map((item) => (
        <Pressable
          key={item.name}
          accessibilityRole="button"
          accessibilityLabel={`创建${item.name}目标`}
          onPress={() => setAdding(item.name)}
          style={[s.row, { gap: 12, minHeight: 38 }]}
        >
          <item.icon size={23} color="#989C9F" />
          <Text style={[s.text, { flex: 1, color: "#666A6D" }]}>{item.name}</Text>
          <Plus size={18} color="#989C9F" />
        </Pressable>
      ))}
      {adding && (
        <Sheet
          title={adding === "Tracking" ? "监控一个目标" : "创建目标"}
          onClose={() => setAdding(undefined)}
        >
          {adding === "Tracking" ? (
            <MonitorForm onDone={() => setAdding(undefined)} />
          ) : (
            <GoalForm category={adding} onDone={() => setAdding(undefined)} />
          )}
        </Sheet>
      )}
      {goal && (
        <Sheet title={goal.title} onClose={() => setSelectedGoal(undefined)}>
          <GoalCard
            goal={goal}
            conflicts={conflicts.get(goal.id)}
            onOpenTask={() => setSelectedGoal(undefined)}
          />
        </Sheet>
      )}
      {monitor && (
        <Sheet title={monitor.title} onClose={() => setSelectedMonitor(undefined)}>
          <MonitorCard monitor={monitor} onOpenTask={() => setSelectedMonitor(undefined)} />
        </Sheet>
      )}
    </View>
  );
}
function GoalForm({ onDone, category }: { onDone: () => void; category?: string }) {
  const { mutate } = useAgentWorkspace();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [milestones, setMilestones] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    setError("");
    try {
      await mutate("/goals", {
        title: title.trim(),
        category,
        description,
        milestones: milestones
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      });
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <Field
        label="你的目标"
        value={title}
        onChangeText={setTitle}
        placeholder="例如：建立三个月应急金"
      />
      <Field label="怎样算成功？" value={description} onChangeText={setDescription} multiline />
      <Field label="里程碑（每行一个）" value={milestones} onChangeText={setMilestones} multiline />
      <ErrorNotice error={error} />
      <Button primary disabled={!title.trim()} busy={busy} onPress={() => void save()}>
        创建目标
      </Button>
    </Card>
  );
}
function GoalCard({
  goal,
  onOpenTask,
  conflicts = [],
}: {
  goal: Goal;
  onOpenTask?: () => void;
  conflicts?: Conflict[];
}) {
  const { data, mutate, delegate } = useAgentWorkspace();
  const { open } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const done = goal.milestones.filter((item) => item.done).length;
  async function update(body: unknown, milestoneId?: string) {
    setBusy(true);
    setError("");
    try {
      await mutate(`/goals/${goal.id}${milestoneId ? `/milestones/${milestoneId}` : ""}`, body);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function plan() {
    setBusy(true);
    setError("");
    try {
      const task = await delegate({
        title: `计划：${goal.title}`,
        prompt: `为这个目标制定一份可执行的计划：${goal.title}。${goal.description}`,
        kind: "plan",
        goalId: goal.id,
        input: {},
      });
      onOpenTask?.();
      open({ type: "task", taskId: task.id });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card style={{ gap: 12 }}>
      <View style={s.between}>
        <Text style={s.muted}>
          已完成 {done} / {goal.milestones.length} 个里程碑
        </Text>
        <Chip tint={goal.status === "completed" ? colors.green : colors.sky}>
          {statusLabel(goal.status)}
        </Chip>
      </View>
      {goal.status === "active" && (
        <CheckRow
          checked={!!goal.important}
          label="重要目标 · 协调排期时优先"
          onPress={() => {
            if (!busy) void update({ important: !goal.important });
          }}
        />
      )}
      {!!goal.description && <Text style={s.muted}>{goal.description}</Text>}
      {goal.status === "active" && goal.review && done < goal.milestones.length && (
        <DeadlineEditor
          key={goal.review.version}
          goal={goal}
          review={goal.review}
          conflicts={conflicts}
        />
      )}
      {goal.milestones.map((milestone) => (
        <View key={milestone.id} style={{ gap: 8 }}>
          <CheckRow
            checked={milestone.done}
            label={milestone.title}
            onPress={() => {
              if (!busy) void update({ done: !milestone.done }, milestone.id);
            }}
          />
          {!milestone.done &&
            goal.schedule?.plan?.slots
              .filter((slot) => slot.id === milestone.id)
              .map((slot) => (
                <Text key={slot.id} style={s.muted}>
                  当前安排 · {slotText(slot)}
                </Text>
              ))}
          {!milestone.done && (
            <Button
              small
              disabled={goal.status !== "active"}
              onPress={() => {
                onOpenTask?.();
                open({ type: "delegate", goalId: goal.id, milestoneId: milestone.id });
              }}
            >
              委派
            </Button>
          )}
          {data?.tasks
            .filter((task) => task.goalId === goal.id && task.milestoneId === milestone.id)
            .map((task) => (
              <TaskCard key={task.id} task={task} compact onOpen={onOpenTask} />
            ))}
        </View>
      ))}
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button
          small
          busy={busy}
          onPress={() => void update({ status: goal.status === "active" ? "paused" : "active" })}
        >
          {goal.status === "active" ? "暂停" : "继续"}
        </Button>
        {goal.status !== "completed" && (
          <Button small busy={busy} onPress={() => void update({ status: "completed" })}>
            完成目标
          </Button>
        )}
        <Button small primary busy={busy} onPress={() => void plan()}>
          规划下一步
        </Button>
      </View>
      {data?.tasks
        .filter(
          (task) =>
            task.goalId === goal.id &&
            (!task.milestoneId || !goal.milestones.some((m) => m.id === task.milestoneId)),
        )
        .map((task) => (
          <TaskCard key={task.id} task={task} compact onOpen={onOpenTask} />
        ))}
    </Card>
  );
}
function MonitorForm({ onDone }: { onDone: () => void }) {
  const { workspace } = useWorkspace();
  const { mutate } = useAgentWorkspace();
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const [condition, setCondition] = useState<Monitor["condition"]>("change");
  const [value, setValue] = useState("");
  const [interval, setInterval] = useState("15");
  const [sample, setSample] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    setError("");
    try {
      const minutes = Number(interval);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080)
        throw new Error("检查间隔必须在 1 到 10080 分钟之间。");
      if (!sample && !/^https?:\/\//i.test(url.trim()))
        throw new Error("请输入公开网页的 http 或 https 地址。");
      await mutate("/monitors", {
        title: title.trim(),
        url: sample ? "sample://availability" : url.trim(),
        condition,
        value,
        intervalMinutes: minutes,
      });
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <Field
        label="你想监控什么？"
        value={title}
        onChangeText={setTitle}
        placeholder="例如：最喜欢的餐厅是否有空位"
      />
      {workspace.mode === "sample" && (
        <CheckRow checked={sample} label="使用内置示例页面" onPress={() => setSample(!sample)} />
      )}
      {!sample && (
        <Field
          label="公开网页地址"
          value={url}
          onChangeText={setUrl}
          autoCapitalize="none"
          placeholder="https://example.com/product"
        />
      )}
      <Text style={[s.small, { marginBottom: 10 }]}>通知条件</Text>
      <View style={[s.row, { gap: 7, flexWrap: "wrap", marginBottom: 16 }]}>
        {(["change", "contains", "price_below"] as const).map((item) => (
          <Button small primary={condition === item} key={item} onPress={() => setCondition(item)}>
            {item === "change" ? "页面发生变化" : item === "contains" ? "出现指定文本" : "价格低于"}
          </Button>
        ))}
      </View>
      {condition !== "change" && (
        <Field
          label={condition === "contains" ? "要查找的文本" : "目标价格"}
          value={value}
          onChangeText={setValue}
        />
      )}
      <Field
        label="检查间隔（分钟）"
        value={interval}
        onChangeText={setInterval}
        keyboardType="number-pad"
      />
      <Text style={[s.small, { marginBottom: 14 }]}>
        {sample
          ? "内置页面的变化只保存在当前工作区。"
          : "MyMuse 会在服务端检查公开页面，并把有意义的变化写入通知。"}
      </Text>
      <ErrorNotice error={error} />
      <Button
        primary
        busy={busy}
        disabled={
          !title.trim() || (!sample && !url.trim()) || (condition !== "change" && !value.trim())
        }
        onPress={() => void save()}
      >
        Start tracking
      </Button>
    </Card>
  );
}
function MonitorCard({ monitor, onOpenTask }: { monitor: Monitor; onOpenTask?: () => void }) {
  const { mutate } = useAgentWorkspace();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function act(action: string) {
    setBusy(true);
    setError("");
    try {
      await mutate(`/monitors/${monitor.id}/control`, { action });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function changeSample() {
    setBusy(true);
    setError("");
    try {
      await mutate("/sample-page", {
        text: `Availability: a table is available. Updated ${new Date().toISOString()}`,
      });
      await mutate(`/monitors/${monitor.id}/control`, { action: "check" });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card style={{ gap: 13 }}>
      <View style={s.between}>
        <Text style={[s.heading, { flex: 1 }]}>{monitor.title}</Text>
        <Chip tint={colors.sky}>{statusLabel(monitor.status)}</Chip>
      </View>
      <Text selectable style={s.small}>
        {monitor.url.startsWith("sample:") ? "内置示例页面" : monitor.url}
      </Text>
      <Text style={s.text}>
        {monitor.condition === "change"
          ? "监控页面变化"
          : monitor.condition === "contains"
            ? `监控是否出现“${monitor.value}”`
            : `价格低于 ${monitor.value}`}
      </Text>
      <Text style={s.small}>
        每 {monitor.intervalMinutes} 分钟检查一次 · 已检查 {monitor.checks} 次
      </Text>
      <Text style={s.small}>
        上次检查：{stamp(monitor.lastCheckedAt)}
        {monitor.status === "active" ? `\n下次检查：${stamp(monitor.nextCheckAt)}` : ""}
      </Text>
      {!!monitor.lastValue && (
        <Text selectable numberOfLines={5} style={s.muted}>
          {monitor.lastValue}
        </Text>
      )}
      <ErrorNotice error={error || monitor.error} />
      {monitor.status !== "stopped" && (
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button
            small
            busy={busy}
            onPress={() => void act(monitor.status === "active" ? "pause" : "resume")}
          >
            {monitor.status === "active" ? "暂停" : "继续"}
          </Button>
          <Button small busy={busy} onPress={() => void act("check")}>
            立即检查
          </Button>
          <Button small danger busy={busy} onPress={() => void act("stop")}>
            停止监控
          </Button>
        </View>
      )}
      {monitor.url.startsWith("sample:") && monitor.status !== "stopped" && (
        <Button small busy={busy} onPress={() => void changeSample()}>
          修改可用状态
        </Button>
      )}
      <TaskLink taskId={monitor.taskId} onOpen={onOpenTask} />
    </Card>
  );
}
function slotText(slot: { start: string; end: string }) {
  const local = (iso: string) =>
    new Date(Date.parse(iso) + 8 * 3600000).toISOString().replace("T", " ");
  return local(slot.start).slice(0, 16) + "–" + local(slot.end).slice(11, 16);
}
function DeadlineEditor({
  goal,
  review,
  conflicts = [],
}: {
  goal: Goal;
  review: GoalReview;
  conflicts?: Conflict[];
}) {
  const { api, notify } = useWorkspace();
  const { mutate } = useAgentWorkspace();
  const [editing, edit] = useState(false);
  const [value, setValue] = useState("");
  const [draft, setDraft] = useState<GoalReview>();
  const [minutes, setMinutes] = useState(0);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/goals/" + encodeURIComponent(goal.id) + "/schedule";
  function change(text: string) {
    setValue(text);
    setDraft(undefined);
    fail("");
  }
  async function submit() {
    if (busy) return;
    const targetDate = value.trim();
    const epoch = Date.parse(targetDate);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
      !Number.isFinite(epoch) ||
      new Date(epoch).toISOString().slice(0, 10) !== targetDate
    ) {
      fail("请填写有效日期，格式为年-月-日，例如 2027-03-05。");
      return;
    }
    if (targetDate < review.asOf) {
      fail("新截止日不能早于今天。");
      return;
    }
    setBusy(true);
    fail("");
    try {
      const request = {
        version: review.version,
        targetDate,
        calendarMinutes: minutes || undefined,
      };
      if (!draft) {
        setDraft(await api.request<GoalReview>("/api/agent" + path + "/preview", request));
        return;
      }
      await mutate(path, { ...request, previewVersion: draft.version });
      edit(false);
      change("");
      notify(
        goal.schedule?.target === targetDate ? "阶段时间已更新" : "截止日已更新为 " + targetDate,
      );
    } catch (e) {
      setDraft(undefined);
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (!editing)
    return (
      <View style={{ gap: 8 }}>
        {conflicts.map(({ slot, reason }) => (
          <View key={slot.id} style={{ gap: 3 }}>
            <Text style={{ color: colors.danger }}>
              {reason} · {goal.milestones.find((m) => m.id === slot.id)?.title}
            </Text>
            <Text style={s.muted}>{slotText(slot)} · 北京时间</Text>
          </View>
        ))}
        <Button
          small
          primary
          onPress={() => {
            setMinutes(goal.schedule?.plan?.minutes ?? 0);
            change(
              goal.schedule && goal.schedule.target >= review.asOf ? goal.schedule.target : "",
            );
            edit(true);
          }}
        >
          {review.phase === "overdue"
            ? "调整截止日"
            : conflicts.length
              ? "重新安排时间"
              : "安排阶段时间"}
        </Button>
      </View>
    );
  return (
    <View style={{ gap: 10 }}>
      {!draft ? (
        <>
          <Field
            label="新截止日（北京时间）"
            placeholder="YYYY-MM-DD"
            value={value}
            editable={!busy}
            onChangeText={change}
            autoCapitalize="none"
            maxLength={10}
          />
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            {[7, 14, 30].map((n) => (
              <Button
                key={n}
                small
                disabled={busy}
                onPress={() =>
                  change(
                    new Date(Date.parse(review.asOf) + n * 86400000).toISOString().slice(0, 10),
                  )
                }
              >
                {n + " 天后"}
              </Button>
            ))}
          </View>
          <CheckRow
            checked={minutes > 0}
            label="避开主日历中的日程"
            onPress={() => {
              if (!busy) {
                setMinutes(minutes ? 0 : 60);
                fail("");
              }
            }}
          />
          {minutes > 0 && (
            <>
              <Text style={s.muted}>每阶段连续用时 · 工作日 9–12 点、14–18 点</Text>
              <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                {[30, 60, 90].map((n) => (
                  <Button
                    small
                    key={n}
                    primary={minutes === n}
                    disabled={busy}
                    onPress={() => {
                      setMinutes(n);
                      fail("");
                    }}
                  >
                    {n + " 分钟"}
                  </Button>
                ))}
              </View>
              <Text style={s.small}>预览和确认时只读主日历，最多 90 天。不会创建日程。</Text>
            </>
          )}
        </>
      ) : (
        <View style={{ gap: 8 }} accessibilityLiveRegion="polite">
          <Text style={s.heading}>排期预览 · 截止 {value.trim()}</Text>
          <Text style={s.muted}>
            保留已完成的 {goal.milestones.length - draft.remaining.length} 个阶段，仅调整剩余阶段。
          </Text>
          {draft.plan && (
            <Text style={s.muted}>
              {draft.plan.source} 主日历 · 北京时间 · 每阶段 {draft.plan.minutes} 分钟
            </Text>
          )}
          {draft.remaining.map((s1, i) => (
            <View
              key={s1.id}
              style={draft.plan ? { gap: 3 } : [s.row, { gap: 10, alignItems: "flex-start" }]}
            >
              <Text style={[s.text, !draft.plan && { flex: 1 }]}>
                {i + 1}. {goal.milestones.find((m) => m.id === s1.id)?.title}
              </Text>
              <Text style={[s.text, { fontVariant: ["tabular-nums"] }]}>
                {draft.plan ? slotText(draft.plan.slots[i]) : s1.baseline}
              </Text>
            </View>
          ))}
          {draft.compressed && !draft.plan && (
            <Text style={{ color: colors.danger }}>
              多个阶段需要在同一天完成，请核对时间是否充足。
            </Text>
          )}
          <Text style={s.small}>确认后，已有的委派审批可能失效，不会自动修改日历。</Text>
        </View>
      )}
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button small primary busy={busy} disabled={!value.trim()} onPress={() => void submit()}>
          {draft ? "确认改期" : "预览排期"}
        </Button>
        {draft && (
          <Button small disabled={busy} onPress={() => setDraft(undefined)}>
            修改日期
          </Button>
        )}
        <Button
          small
          disabled={busy}
          onPress={() => {
            edit(false);
            change("");
          }}
        >
          取消改期
        </Button>
      </View>
    </View>
  );
}
function ReviewAction({ item }: { item: AgentNotification }) {
  const { data, mutate } = useAgentWorkspace();
  const { open } = useWorkspace();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const goal = data?.goals.find((g) => "review/" + g.id === item.topic);
  const review = goal?.review;
  if (
    goal &&
    review &&
    (review.phase === "overdue" ||
      (review.phase === "on_track" && item.reviewCycle?.startsWith("slot/"))) &&
    item.reviewVersion === review.version
  )
    return <DeadlineEditor key={review.version} goal={goal} review={review} />;
  if (!item.reviewVersion || review?.phase !== "behind" || review.version !== item.reviewVersion)
    return null;
  const existing = data?.tasks.find((t) => t.recoveryVersion === item.reviewVersion);
  const step = goal?.milestones.find((m) => m.id === review.nextId);
  if (!step) return null;
  if (existing)
    return (
      <Button small primary onPress={() => open({ type: "task", taskId: existing.id })}>
        查看补救任务
      </Button>
    );
  async function start() {
    setBusy(true);
    setError("");
    try {
      const task = await mutate<AgentTask>("/notifications/" + item.id + "/delegate", {
        version: item.reviewVersion,
      });
      open({ type: "task", taskId: task.id });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (!preview)
    return (
      <Button small primary onPress={() => setPreview(true)}>
        查看补救建议
      </Button>
    );
  return (
    <View style={{ gap: 9 }}>
      <Text style={s.text}>委派「{step.title}」</Text>
      <Text style={s.text}>
        MyMuse
        会核对已有进度，尝试完成这一阶段，缺少资料时向你提问。发信和日历变更仍需审批，成果由你确认。
      </Text>
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button small primary busy={busy} onPress={() => void start()}>
          确认委派
        </Button>
        <Button small disabled={busy} onPress={() => setPreview(false)}>
          暂不委派
        </Button>
      </View>
    </View>
  );
}
export function NotificationsSheet() {
  const { data, mutate } = useAgentWorkspace();
  const { close, open } = useWorkspace();
  const [error, setError] = useState("");
  async function read(id: string, taskId?: string) {
    try {
      await mutate(`/notifications/${id}/read`, {});
      if (taskId) open({ type: "task", taskId });
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <Sheet title="通知" subtitle="需要你关注的结果与决定。" onClose={close}>
      <View style={{ gap: 14 }}>
        <ErrorNotice error={error} />
        {data?.notifications.map((item) => (
          <DynamicContent key={item.id}>
            <Card style={{ gap: 8, backgroundColor: item.read ? colors.card : colors.sky }}>
              <View style={s.between}>
                <Text style={[s.heading, { flex: 1 }]}>{item.title}</Text>
                {!item.read && <Chip>新</Chip>}
              </View>
              <Text style={s.muted}>{item.body}</Text>
              <Text style={s.small}>{stamp(item.createdAt)}</Text>
              {item.reviewVersion && <ReviewAction item={item} />}
              {item.topic && item.feedback !== "mute" && (
                <Button
                  small
                  onPress={() =>
                    void mutate("/notifications/" + item.id + "/feedback", {
                      feedback: "dismissed",
                    }).catch((e) => setError(errorText(e)))
                  }
                >
                  略过这次提醒
                </Button>
              )}
              {item.topic && (
                <Button
                  small
                  onPress={() =>
                    void mutate("/notifications/" + item.id + "/feedback", {
                      feedback: item.feedback === "mute" ? "resume" : "mute",
                    }).catch((e) => setError(errorText(e)))
                  }
                >
                  {item.feedback === "mute" ? "恢复此主题提醒" : "暂停此主题提醒"}
                </Button>
              )}
              <Button small onPress={() => void read(item.id, item.taskId)}>
                {item.taskId ? "查看任务" : item.read ? "已读" : "标为已读"}
              </Button>
            </Card>
          </DynamicContent>
        ))}
        {!data?.notifications.length && (
          <Empty
            icon={Bell}
            title="暂时没有新通知"
            detail="任务结果、重要变化和需要你确认的事项会显示在这里。"
          />
        )}
      </View>
    </Sheet>
  );
}
export function AppsScreen() {
  const { navigate, open } = useWorkspace();
  const { data, mutate } = useAgentWorkspace();
  const [query, setQuery] = useState("");
  const [settings, setSettings] = useState(false);
  const [name, setName] = useState(data?.identity.name || "MyMuse");
  const [tone, setTone] = useState(data?.identity.tone || "warm");
  const [avatar, setAvatar] = useState(data?.identity.avatar || "sky");
  const [showChatUpdates, setShowChatUpdates] = useState(data?.identity.showChatUpdates !== false);
  const [memory, setMemory] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data?.identity) {
      setName(data.identity.name);
      setTone(data.identity.tone);
      setAvatar(data.identity.avatar || "sky");
      setShowChatUpdates(data.identity.showChatUpdates !== false);
    }
  }, [
    data?.identity.name,
    data?.identity.tone,
    data?.identity.avatar,
    data?.identity.showChatUpdates,
  ]);
  async function save(path: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await mutate(path, body);
      if (path === "/memories") setMemory("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const shortcuts = [
    {
      section: "mail" as const,
      title: "邮件",
      detail: "阅读消息并准备回复",
      icon: Mail,
    },
    {
      section: "calendar" as const,
      title: "日历",
      detail: "日程与需要审批的邀请",
      icon: CalendarDays,
    },
    {
      section: "browser" as const,
      title: "Agent 电脑",
      detail: "持久浏览器会话",
      icon: Globe2,
    },
    {
      section: "files" as const,
      title: "文件",
      detail: "PDF、表单与填写副本",
      icon: FileText,
    },
  ];
  return (
    <View style={{ gap: 22 }}>
      <AgentStatus />
      <Field label="搜索应用" value={query} onChangeText={setQuery} placeholder="搜索连接器" />
      <ConnectionsScreen query={query} />
      <Text style={s.heading}>在你的电脑中</Text>
      <Card style={{ paddingVertical: 3, backgroundColor: "#F4F5F6" }}>
        {shortcuts
          .filter((item) =>
            `${item.title} ${item.detail}`.toLowerCase().includes(query.toLowerCase()),
          )
          .map((item) => (
            <LinkRow
              key={item.section}
              icon={item.icon}
              title={item.title}
              detail={item.detail}
              onPress={() =>
                item.section === "browser" ? open({ type: "computer" }) : navigate(item.section)
              }
            />
          ))}
      </Card>
      <Button onPress={() => setSettings(!settings)}>
        {settings ? "关闭 Agent 设置" : "个性与记忆"}
      </Button>
      {settings && (
        <>
          <Card style={{ gap: 10 }}>
            <SectionHeading title="你的 Agent" />
            <View style={[s.row, { gap: 16, justifyContent: "center", marginBottom: 12 }]}>
              {(["sky", "sand", "lilac"] as const).map((item) => (
                <Pressable
                  key={item}
                  accessibilityRole="radio"
                  accessibilityLabel={`${statusLabel(item)}头像`}
                  accessibilityState={{ checked: avatar === item }}
                  onPress={() => setAvatar(item)}
                  style={{
                    padding: 7,
                    borderRadius: 24,
                    backgroundColor: avatar === item ? colors.sky : colors.canvas,
                  }}
                >
                  <Mascot size={62} variant={item} />
                </Pressable>
              ))}
            </View>
            <Field label="名称" value={name} onChangeText={setName} />
            <View style={[s.row, { gap: 8 }]}>
              {(["warm", "concise", "thoughtful"] as const).map((item) => (
                <Button key={item} small primary={tone === item} onPress={() => setTone(item)}>
                  {statusLabel(item)}
                </Button>
              ))}
            </View>
            <CheckRow
              label="在对话中显示后台进展"
              checked={showChatUpdates}
              onPress={() => setShowChatUpdates(!showChatUpdates)}
            />
            <Text style={s.small}>
              Activity and notifications always keep the full record, including requests for
              approval.
            </Text>
            <Button
              busy={busy}
              disabled={!name.trim()}
              onPress={() =>
                void save("/identity", { name: name.trim(), tone, avatar, showChatUpdates })
              }
            >
              Save preferences
            </Button>
          </Card>
          <Card style={{ gap: 12 }}>
            <SectionHeading title="记忆" />
            <Text style={s.muted}>你可以查看、修正或删除的上下文。</Text>
            {data?.memories.map((item) => (
              <MemoryRow key={item.id} memory={item} />
            ))}
            <Field
              label="记住关于我的信息"
              value={memory}
              onChangeText={setMemory}
              placeholder="例如：我更偏好上午开会"
            />
            <Button
              busy={busy}
              disabled={!memory.trim()}
              onPress={() =>
                void save("/memories", { text: memory.trim(), source: "用户在设置中手动添加" })
              }
            >
              Remember
            </Button>
          </Card>
        </>
      )}
      <ErrorNotice error={error} />
    </View>
  );
}
function MemoryRow({ memory }: { memory: AgentMemory }) {
  const { mutate } = useAgentWorkspace();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.text);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function act(forget: boolean) {
    setBusy(true);
    setError("");
    try {
      await mutate(`/memories/${memory.id}${forget ? "/forget" : ""}`, forget ? {} : { text });
      setEditing(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View
      style={{ gap: 8, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: colors.line }}
    >
      {editing ? (
        <Field label="记忆内容" value={text} onChangeText={setText} />
      ) : (
        <Text style={s.text}>{memory.text}</Text>
      )}
      <Text style={s.small}>
        {memory.source} · {stamp(memory.createdAt)}
      </Text>
      <View style={[s.row, { gap: 8 }]}>
        {editing ? (
          <Button small busy={busy} disabled={!text.trim()} onPress={() => void act(false)}>
            Save correction
          </Button>
        ) : (
          <Button small onPress={() => setEditing(true)}>
            Edit
          </Button>
        )}
        <Button small danger busy={busy} onPress={() => void act(true)}>
          Forget
        </Button>
      </View>
      <ErrorNotice error={error} />
    </View>
  );
}
