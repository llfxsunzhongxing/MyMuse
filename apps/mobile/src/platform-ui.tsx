import {
  Brain,
  CalendarDays,
  Check,
  Download,
  FileText,
  Globe2,
  HardDrive,
  Play,
  Power,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Platform, Text, TextInput, View } from "react-native";
import type { CalendarEvent, HandoffState, PolicyDecision } from "../../../packages/domain/src";
import type { GuestFileEntry } from "../../../packages/domain/src/guest-workspace";
import { localizeError, zhDateTime } from "./localization";
import { PersonalPanel } from "./personal-panel";
import { BrowserScreen, FilesScreen } from "./screens";
import { useMuseThread } from "./threads";
import { Button, Card, colors, Empty, ErrorNotice, Field, s } from "./ui";
import { useSyncRefresh } from "./use-sync-refresh";
import { useWorkspace } from "./workspace";

const mono = Platform.OS === "ios" ? "Menlo" : "monospace";
const machineStatusLabel = (value: unknown) =>
  ({
    running: "运行中",
    stopped: "已停止",
    missing: "尚未创建",
    error: "异常",
  })[String(value)] || String(value || "等待中");
const providerLabel = (value: unknown) =>
  ({ fake: "模拟", docker: "Docker", "cloud-hypervisor": "Cloud Hypervisor" })[String(value)] ||
  String(value || "未知");
const memoryLayerLabel = (value: string) =>
  ({ background: "背景", task: "当前任务", history: "历史" })[value] || value;
const memoryStatusLabel = (value: string) =>
  ({ observed: "已观察", inferred: "推断", stale: "已过期" })[value] || value;
const originLabel = (value: string) =>
  ({ human: "人类", agent: "Agent", scheduled: "计划任务" })[value] || value;
const resultLabel = (value: string) =>
  ({
    succeeded: "成功",
    failed: "失败",
    capability_issued: "已签发能力令牌",
  })[value] || value;
const levelLabel = (value: string) =>
  ({
    read: "只读",
    private_write: "私有写入",
    external_write: "对外写入",
    irreversible: "不可逆",
  })[value] || value;
const decisionLabel = (value: string) =>
  ({ allow: "允许", approve: "需要审批", deny: "拒绝" })[value] || value;
const actionLabel = (value: string) =>
  ({
    "machine.start": "启动电脑",
    "machine.stop": "停止电脑",
    "machine.status": "查询电脑状态",
    "machine.snapshot": "创建电脑快照",
    "machine.restore": "恢复电脑快照",
    "machine.exec": "运行终端命令",
    "credential.save": "保存凭据",
    "egress.get": "外部读取",
    "egress.head": "外部读取",
    "egress.post": "外部写入",
    "egress.put": "外部写入",
    "egress.patch": "外部写入",
    "egress.delete": "外部删除",
  })[value] || value;

export function ComputerScreen() {
  const { api } = useWorkspace();
  const [machines, setMachines] = useState<{ provider: string; agentIds: string[] }>();
  const [agentId, setAgentId] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .request<{ provider: string; agentIds: string[] }>("/api/platform/agents")
      .then((result) => {
        if (!active) return;
        setMachines(result);
        setAgentId((previous) =>
          result.agentIds.includes(previous) ? previous : (result.agentIds[0] ?? ""),
        );
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [api]);
  return (
    <View style={{ gap: 12 }}>
      <ErrorNotice error={error} />
      {machines && machines.agentIds.length > 1 && (
        <Card style={{ gap: 8 }}>
          <Text style={s.heading}>选择电脑</Text>
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            {machines.agentIds.map((id) => (
              <Button key={id} small primary={agentId === id} onPress={() => setAgentId(id)}>
                {id}
              </Button>
            ))}
          </View>
        </Card>
      )}
      {!!agentId && <MachineScreen key={agentId} agentId={agentId} provider={machines?.provider} />}
    </View>
  );
}

function MachineScreen({ agentId, provider }: { agentId: string; provider?: string }) {
  const { api, notify } = useWorkspace();
  const machinePath = `/api/platform/machines/${encodeURIComponent(agentId)}`;
  const [tab, setTab] = useState<"Browser" | "Terminal" | "Files">("Browser");
  const [status, setStatus] = useState<Record<string, unknown>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [command, setCommand] = useState("");
  const [output, setOutput] = useState("");
  const [confirmRestore, setConfirmRestore] = useState(false);
  const latestSnapshotId =
    typeof status?.latestSnapshotId === "string" ? status.latestSnapshotId : undefined;

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.request<Record<string, unknown>>(`${machinePath}/status`, {}));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api, machinePath]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSyncRefresh(refresh, (type) => type === "machine.updated");

  async function action(name: string, extra: Record<string, unknown> = {}) {
    setBusy(name);
    setError("");
    try {
      const result = await api.request<Record<string, unknown>>(`${machinePath}/${name}`, extra);
      if (name === "exec") {
        setOutput(
          [
            String(result.output || ""),
            result.timedOut ? "命令超时" : `退出码 ${result.exitCode ?? "未知"}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } else {
        await refresh();
        notify(
          {
            start: "电脑已启动",
            stop: "电脑已停止",
            snapshot: "电脑快照已创建",
            restore: "电脑已恢复",
          }[name] || "电脑状态已更新",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.row, { gap: 10 }]}>
          <HardDrive size={22} color={colors.blueDark} />
          <View style={{ flex: 1 }}>
            <Text style={s.heading}>个人云电脑</Text>
            <Text style={s.small}>
              {status?.provider || provider
                ? providerLabel(status?.provider || provider)
                : "正在检查执行器"}{" "}
              · {machineStatusLabel(status?.status || status?.detail)}
            </Text>
          </View>
        </View>
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button
            small
            icon={Play}
            busy={busy === "start"}
            disabled={!!busy}
            onPress={() => void action("start")}
          >
            启动
          </Button>
          <Button
            small
            icon={Power}
            busy={busy === "stop"}
            disabled={!!busy}
            onPress={() => void action("stop")}
          >
            停止
          </Button>
          <Button
            small
            icon={Download}
            busy={busy === "snapshot"}
            disabled={!!busy}
            onPress={() => void action("snapshot")}
          >
            创建快照
          </Button>
          {latestSnapshotId && (
            <Button
              small
              icon={RotateCcw}
              disabled={!!busy}
              onPress={() => setConfirmRestore(true)}
            >
              恢复最近快照
            </Button>
          )}
          <Button small icon={RotateCcw} onPress={() => void refresh()}>
            刷新
          </Button>
        </View>
        {confirmRestore && latestSnapshotId && (
          <View style={{ gap: 8 }}>
            <Text style={s.text}>恢复会覆盖创建快照后在这台电脑上产生的更改。</Text>
            <View style={[s.row, { gap: 8 }]}>
              <Button small disabled={!!busy} onPress={() => setConfirmRestore(false)}>
                取消
              </Button>
              <Button
                small
                primary
                disabled={!!busy}
                onPress={() => {
                  setConfirmRestore(false);
                  void action("restore", { snapshotId: latestSnapshotId });
                }}
              >
                确认恢复
              </Button>
            </View>
          </View>
        )}
        <ErrorNotice error={error} />
      </Card>
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button primary={tab === "Browser"} icon={Globe2} onPress={() => setTab("Browser")}>
          浏览器
        </Button>
        <Button primary={tab === "Terminal"} icon={Terminal} onPress={() => setTab("Terminal")}>
          终端
        </Button>
        <Button primary={tab === "Files"} icon={FileText} onPress={() => setTab("Files")}>
          文件
        </Button>
      </View>
      {tab === "Browser" ? (
        provider === "cloud-hypervisor" ? (
          <GuestBrowser machinePath={machinePath} />
        ) : (
          <BrowserScreen />
        )
      ) : tab === "Files" ? (
        provider === "cloud-hypervisor" ? (
          <GuestFiles machinePath={machinePath} />
        ) : (
          <FilesScreen />
        )
      ) : (
        <Card style={{ gap: 12 }}>
          <Text style={s.heading}>沙箱终端</Text>
          <Text style={s.small}>
            命令只在已配置的隔离执行器中运行。模拟模式只返回模拟结果，不会在宿主机执行。
          </Text>
          <Field
            label="命令"
            value={command}
            onChangeText={setCommand}
            placeholder="pwd"
            autoCapitalize="none"
          />
          <Button
            primary
            busy={busy === "exec"}
            disabled={!command.trim() || !!busy}
            onPress={() => void action("exec", { command, timeoutMs: 30000 })}
          >
            运行命令
          </Button>
          <TextInput
            editable={false}
            multiline
            value={output}
            placeholder="命令输出会显示在这里"
            style={{
              minHeight: 130,
              borderWidth: 1,
              borderColor: colors.line,
              borderRadius: 14,
              padding: 12,
              fontFamily: mono,
              fontSize: 12,
              color: colors.text,
              backgroundColor: colors.sky,
            }}
          />
        </Card>
      )}
    </View>
  );
}

function GuestBrowser({ machinePath }: { machinePath: string }) {
  const { api } = useWorkspace();
  const [path, setPath] = useState("");
  const [page, setPage] = useState<{ title: string; text: string; truncated?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function open(current = false) {
    setBusy(true);
    setError("");
    setPage(undefined);
    try {
      const relativePath = path.trim().split("/").map(encodeURIComponent).join("/");
      setPage(
        await api.request(
          `${machinePath}/browser-read`,
          current ? {} : { url: `workspace:/${relativePath}` },
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card style={{ gap: 12 }}>
      <Text style={s.heading}>电脑内浏览器</Text>
      <Field
        label="网页文件路径"
        value={path}
        onChangeText={setPath}
        placeholder="输入工作区里的网页文件路径"
        autoCapitalize="none"
      />
      <Button primary busy={busy} disabled={!path.trim() || busy} onPress={() => void open()}>
        读取网页
      </Button>
      <Button small disabled={busy} onPress={() => void open(true)}>
        读取当前页面
      </Button>
      <ErrorNotice error={error} />
      {page && (
        <View style={{ gap: 6 }}>
          <Text style={s.heading}>{page.title}</Text>
          <Text selectable style={s.text}>
            {page.text}
          </Text>
          {page.truncated && <Text style={s.muted}>页面内容已截断。</Text>}
        </View>
      )}
    </Card>
  );
}

function GuestFiles({ machinePath }: { machinePath: string }) {
  const { api, notify } = useWorkspace();
  const [files, setFiles] = useState<GuestFileEntry[]>([]);
  const [directory, setDirectory] = useState("");
  const [path, setPath] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    async (path: string) => {
      const result = await api.request<{ files: GuestFileEntry[] }>(
        `${machinePath}/files-list`,
        path ? { path } : {},
      );
      setFiles(result.files);
      setDirectory(path);
    },
    [api, machinePath],
  );
  useEffect(() => {
    void load("").catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [load]);
  async function run(action: "list" | "read" | "write", filePath = path.trim()) {
    setBusy(true);
    setError("");
    try {
      if (action === "read") {
        const file = await api.request<{ path: string; text: string }>(`${machinePath}/file-read`, {
          path: filePath,
        });
        setPath(file.path);
        setText(file.text);
      } else if (action === "write") {
        await api.request(`${machinePath}/file-write`, { path: filePath, text });
        notify("文件已保存到当前电脑");
      }
      if (action === "list") await load(filePath);
      if (action === "write") await load(directory);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card style={{ gap: 12 }}>
      <Text style={s.heading}>电脑工作区</Text>
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button small disabled={busy} onPress={() => void run("list", directory)}>
          刷新文件
        </Button>
        {!!directory && (
          <Button
            small
            disabled={busy}
            onPress={() => void run("list", directory.split("/").slice(0, -1).join("/"))}
          >
            上一级
          </Button>
        )}
        {files.map((file) => (
          <Button
            key={file.path}
            small
            disabled={busy}
            onPress={() => void run(file.directory ? "list" : "read", file.path)}
          >
            {file.path}
          </Button>
        ))}
      </View>
      <Field label="文件路径" value={path} onChangeText={setPath} autoCapitalize="none" />
      <Field label="文本内容" value={text} onChangeText={setText} multiline />
      <View style={[s.row, { gap: 8 }]}>
        <Button small disabled={busy || !path.trim()} onPress={() => void run("read")}>
          读取文件
        </Button>
        <Button small primary disabled={busy || !path.trim()} onPress={() => void run("write")}>
          保存文本
        </Button>
      </View>
      <ErrorNotice error={error} />
    </Card>
  );
}

function isoLocal(value: Date) {
  const offset = -value.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}T${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:00${sign}${hours}:${minutes}`;
}

export function LocalCalendarScreen() {
  const { api, notify } = useWorkspace();
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [title, setTitle] = useState("");
  const [location, setLocation] = useState("");
  const [start, setStart] = useState(() => isoLocal(new Date(Date.now() + 3600_000)));
  const [end, setEnd] = useState(() => isoLocal(new Date(Date.now() + 7200_000)));
  const [importText, setImportText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const timeMin = new Date(Date.now() - 30 * 86400_000).toISOString();
      const timeMax = new Date(Date.now() + 330 * 86400_000).toISOString();
      setEvents(
        await api.request<CalendarEvent[]>(
          `/api/calendar/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`,
        ),
      );
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  useSyncRefresh(load, (type) => type.startsWith("calendar."));
  async function create() {
    setBusy(true);
    setError("");
    try {
      await api.request("/api/calendar/events", {
        title,
        start,
        end,
        timeZone: "Asia/Shanghai",
        location,
        description: "",
      });
      setTitle("");
      setLocation("");
      await load();
      notify("日程已保存");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    await api.request(`/api/calendar/events/${id}`, undefined, "DELETE");
    await load();
  }
  async function importIcs() {
    setBusy(true);
    try {
      const result = await api.request<{ imported: number }>("/api/calendar/import", {
        ics: importText,
      });
      setImportText("");
      await load();
      notify(`已导入 ${result.imported} 条日程`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function exportIcs() {
    const response = await fetch(api.url("/api/calendar/export"), {
      headers: { Authorization: `Bearer ${api.token}` },
    });
    if (!response.ok) throw new Error("日历导出失败，请稍后重试。");
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "mymuse-calendar.ics";
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.row, { gap: 10 }]}>
          <CalendarDays size={21} color={colors.blueDark} />
          <Text style={s.heading}>新建本地日程</Text>
        </View>
        <Field
          label="标题"
          value={title}
          onChangeText={setTitle}
          placeholder="例如：准备下一阶段计划"
        />
        <Field
          label="开始时间（含时区的 ISO 格式）"
          value={start}
          onChangeText={setStart}
          autoCapitalize="none"
        />
        <Field
          label="结束时间（含时区的 ISO 格式）"
          value={end}
          onChangeText={setEnd}
          autoCapitalize="none"
        />
        <Field label="地点" value={location} onChangeText={setLocation} />
        <Button primary busy={busy} disabled={!title.trim()} onPress={() => void create()}>
          添加日程
        </Button>
        <ErrorNotice error={error} />
      </Card>
      {events.length ? (
        events.map((event) => (
          <Card key={event.id} style={{ gap: 6 }}>
            <View style={[s.row, { justifyContent: "space-between", gap: 12 }]}>
              <View style={{ flex: 1 }}>
                <Text style={s.heading}>{event.title}</Text>
                <Text style={s.small}>
                  {new Date(event.start).toLocaleString("zh-CN")} –{" "}
                  {new Date(event.end).toLocaleTimeString("zh-CN")}
                </Text>
                {!!event.location && <Text style={s.small}>{event.location}</Text>}
              </View>
              <Button small icon={Trash2} onPress={() => void remove(event.id)}>
                删除
              </Button>
            </View>
          </Card>
        ))
      ) : (
        <Empty icon={CalendarDays} title="还没有日程" detail="本地日历不依赖第三方账号。" />
      )}
      <Card style={{ gap: 10 }}>
        <View style={[s.row, { gap: 10 }]}>
          <Upload size={19} color={colors.blueDark} />
          <Text style={s.heading}>导入 ICS</Text>
        </View>
        <TextInput
          multiline
          value={importText}
          onChangeText={setImportText}
          placeholder="粘贴 iCalendar 内容"
          style={{
            minHeight: 100,
            borderWidth: 1,
            borderColor: colors.line,
            borderRadius: 12,
            padding: 12,
            color: colors.text,
          }}
        />
        <Button
          small
          icon={Upload}
          busy={busy}
          disabled={!importText}
          onPress={() => void importIcs()}
        >
          导入日程
        </Button>
        <Button small icon={Download} onPress={() => void exportIcs()}>
          导出日历
        </Button>
      </Card>
    </View>
  );
}

type MemoryItem = {
  id: string;
  scope: "shared" | "thread";
  threadId?: string;
  layer: string;
  text: string;
  source: string;
  status: string;
  updatedAt: string;
};

const emptyHandoff: HandoffState = {
  lastProcessed: "",
  filesChanged: [],
  unfinished: [],
  openConclusions: [],
  updatedAt: new Date(0).toISOString(),
};

export function MemoryScreen() {
  const { api, notify } = useWorkspace();
  const { selection } = useMuseThread();
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [handoff, setHandoff] = useState<HandoffState>(emptyHandoff);
  const [text, setText] = useState("");
  const [scope, setScope] = useState<"shared" | "thread" | "all">("thread");
  const [writeScope, setWriteScope] = useState<"shared" | "thread">("thread");
  const [threadLayer, setThreadLayer] = useState<"task" | "history">("task");
  const [editingHandoff, setEditingHandoff] = useState(false);
  const [handoffLastProcessed, setHandoffLastProcessed] = useState("");
  const [handoffFilesChanged, setHandoffFilesChanged] = useState("");
  const [handoffUnfinished, setHandoffUnfinished] = useState("");
  const [handoffConclusions, setHandoffConclusions] = useState("");
  const [confirmForget, setConfirmForget] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    if (!selection) return;
    try {
      const query = new URLSearchParams({
        agentId: "default",
        scope,
        threadId: selection.id,
      });
      const result = await api.request<{ memories: MemoryItem[]; handoff: HandoffState }>(
        `/api/memory?${query.toString()}`,
      );
      setMemories(result.memories);
      setHandoff(result.handoff);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api, scope, selection]);
  useEffect(() => {
    void load();
  }, [load]);
  useSyncRefresh(load, (type) => type === "memory.created" || type === "handoff.updated");
  async function remember() {
    if (!selection) return;
    setBusy(true);
    try {
      await api.request("/api/memory", {
        agentId: "default",
        scope: writeScope,
        threadId: writeScope === "thread" ? selection.id : undefined,
        layer: writeScope === "shared" ? "background" : threadLayer,
        text,
        source:
          writeScope === "shared"
            ? "用户添加的共享背景"
            : threadLayer === "history"
              ? `用户在会话“${selection.name}”中添加的历史索引`
              : `用户在会话“${selection.name}”中添加`,
        status: "observed",
      });
      setText("");
      await load();
      notify("记忆已保存，并记录了来源");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function editHandoff() {
    setHandoffLastProcessed(handoff.lastProcessed);
    setHandoffFilesChanged(handoff.filesChanged.join("\n"));
    setHandoffUnfinished(handoff.unfinished.join("\n"));
    setHandoffConclusions(handoff.openConclusions.join("\n"));
    setError("");
    setEditingHandoff(true);
  }
  function lines(value: string) {
    return value
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  async function saveHandoff() {
    if (!selection || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.request<HandoffState>(
        "/api/memory/handoff",
        {
          agentId: "default",
          threadId: selection.id,
          lastProcessed: handoffLastProcessed.trim(),
          filesChanged: lines(handoffFilesChanged),
          unfinished: lines(handoffUnfinished),
          openConclusions: lines(handoffConclusions),
        },
        "PATCH",
      );
      setHandoff(result);
      setEditingHandoff(false);
      notify("会话交接状态已保存");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function forgetMemory(id: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.request(`/api/agent/memories/${id}/forget`, {});
      setConfirmForget("");
      await load();
      notify("记忆已删除");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  if (!selection)
    return (
      <View style={{ gap: 18 }}>
        <PersonalPanel />
        <Empty icon={Brain} title="正在打开主对话" detail="会话载入后可以查看交接记录。" />
      </View>
    );
  return (
    <View style={{ gap: 18 }}>
      <PersonalPanel />
      <Card style={{ gap: 10 }}>
        <View style={s.between}>
          <View style={[s.row, { gap: 10 }]}>
            <Brain size={21} color={colors.blueDark} />
            <Text style={s.heading}>先读交接，再查历史</Text>
          </View>
          {!editingHandoff && (
            <Button small onPress={editHandoff}>
              编辑交接
            </Button>
          )}
        </View>
        {editingHandoff ? (
          <>
            <Field
              label="最近处理"
              value={handoffLastProcessed}
              onChangeText={setHandoffLastProcessed}
              multiline
            />
            <Field
              label="文件变更（每行一项）"
              value={handoffFilesChanged}
              onChangeText={setHandoffFilesChanged}
              multiline
              autoCapitalize="none"
            />
            <Field
              label="未完成（每行一项）"
              value={handoffUnfinished}
              onChangeText={setHandoffUnfinished}
              multiline
            />
            <Field
              label="未决结论（每行一项）"
              value={handoffConclusions}
              onChangeText={setHandoffConclusions}
              multiline
            />
            <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
              <Button primary busy={busy} onPress={() => void saveHandoff()}>
                保存交接
              </Button>
              <Button disabled={busy} onPress={() => setEditingHandoff(false)}>
                取消
              </Button>
            </View>
          </>
        ) : (
          <>
            <Text style={s.small}>最近处理：{handoff.lastProcessed || "暂无任务交接"}</Text>
            <Text style={s.small}>文件变更：{handoff.filesChanged.join("、") || "无"}</Text>
            <Text style={s.small}>未完成：{handoff.unfinished.join(" · ") || "无"}</Text>
            <Text style={s.small}>未决结论：{handoff.openConclusions.join(" · ") || "无"}</Text>
          </>
        )}
      </Card>
      <Card style={{ gap: 10 }}>
        <Text style={s.heading}>记住一条信息</Text>
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button small primary={writeScope === "thread"} onPress={() => setWriteScope("thread")}>
            当前会话
          </Button>
          <Button small primary={writeScope === "shared"} onPress={() => setWriteScope("shared")}>
            共享背景
          </Button>
        </View>
        {writeScope === "thread" && (
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            <Button small primary={threadLayer === "task"} onPress={() => setThreadLayer("task")}>
              当前任务
            </Button>
            <Button
              small
              primary={threadLayer === "history"}
              onPress={() => setThreadLayer("history")}
            >
              历史索引
            </Button>
          </View>
        )}
        <Text style={s.small}>
          {writeScope === "shared"
            ? "所有会话都可读取这条稳定偏好。"
            : threadLayer === "history"
              ? "只作为当前会话的历史索引；上下文需要详情时再按来源回查原文。"
              : `只作为“${selection.name}”的当前任务记忆。`}
        </Text>
        <Field label="事实或偏好" value={text} onChangeText={setText} multiline />
        <Button primary busy={busy} disabled={!text.trim()} onPress={() => void remember()}>
          保存记忆
        </Button>
        <ErrorNotice error={error} />
      </Card>
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button small primary={scope === "thread"} onPress={() => setScope("thread")}>
          当前会话
        </Button>
        <Button small primary={scope === "shared"} onPress={() => setScope("shared")}>
          共享背景
        </Button>
        <Button small primary={scope === "all"} onPress={() => setScope("all")}>
          全部
        </Button>
      </View>
      {memories.map((memory) => (
        <Card key={memory.id} style={{ gap: 5 }}>
          <Text style={s.text}>{memory.text}</Text>
          <Text style={s.small}>
            {memory.scope === "shared" ? "共享背景" : "当前会话"} · {memoryLayerLabel(memory.layer)}{" "}
            · {memoryStatusLabel(memory.status)} · {memory.source}
          </Text>
          <View style={[s.row, { gap: 8, marginTop: 6, flexWrap: "wrap" }]}>
            {confirmForget === memory.id ? (
              <>
                <Button small danger busy={busy} onPress={() => void forgetMemory(memory.id)}>
                  确认删除
                </Button>
                <Button small disabled={busy} onPress={() => setConfirmForget("")}>
                  取消
                </Button>
              </>
            ) : (
              <Button small danger disabled={busy} onPress={() => setConfirmForget(memory.id)}>
                删除
              </Button>
            )}
          </View>
        </Card>
      ))}
      {!memories.length && (
        <Empty icon={Brain} title="还没有记忆" detail="每条记忆都会保留来源，并区分观察与推断。" />
      )}
    </View>
  );
}

type AuditRow = {
  id: string;
  action: string;
  resource: string;
  result: string;
  origin: string;
  trace_id: string;
  created_at: string;
};
type AuditBatchRow = {
  id: string;
  agent_id: string;
  origin: string;
  human_request_id: string;
  policy_version: string;
  trace_id: string;
  action_summary: string[];
  item_count: number;
  first_event_at: string;
  last_event_at: string;
  created_at: string;
};

export function SecurityScreen() {
  const { api, notify } = useWorkspace();
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [auditBatches, setAuditBatches] = useState<AuditBatchRow[]>([]);
  const [autonomy, setAutonomy] = useState<Record<string, unknown>>({});
  const [provider, setProvider] = useState("unknown");
  const [policyVersion, setPolicyVersion] = useState("");
  const [risk, setRisk] = useState<PolicyDecision>();
  const [credentialTarget, setCredentialTarget] = useState("https://api.example.com");
  const [credentialSecret, setCredentialSecret] = useState("");
  const [credentialId, setCredentialId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const result = await api.request<{
        autonomy: Record<string, unknown>;
        audit: AuditRow[];
        auditBatches: AuditBatchRow[];
        machineProvider: string;
        policyVersion: string;
      }>("/api/security");
      setAudit(result.audit);
      setAuditBatches(result.auditBatches ?? []);
      setAutonomy(result.autonomy);
      setProvider(result.machineProvider);
      setPolicyVersion(result.policyVersion);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  useSyncRefresh(load, (type) => type === "audit.recorded" || type.startsWith("security."));
  async function evaluate() {
    setRisk(
      await api.request<PolicyDecision>("/api/security/risk", {
        agentId: "default",
        action: "http.post",
        resource: "https://example.com/demo",
        readOnly: false,
        privateWrite: false,
        external: true,
        irreversible: false,
        contaminated: false,
        actor: {
          spiffeId: "spiffe://mymuse.local/agent/default",
          origin: "agent",
          humanRequestId: "security-demo",
        },
        traceId: crypto.randomUUID().replace(/-/g, ""),
      }),
    );
  }
  async function restore() {
    await api.request("/api/security/autonomy/restore", {});
    await load();
    notify("已由人类所有者恢复自主外网权限");
  }
  async function saveCredential() {
    setBusy(true);
    try {
      const saved = await api.request<{ id: string }>("/api/security/credentials", {
        agentId: "default",
        kind: "bearer",
        target: credentialTarget,
        secret: credentialSecret,
        scopes: [],
      });
      setCredentialSecret("");
      setCredentialId(saved.id);
      await load();
      notify("凭据已由基础设施服务加密保存");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 10 }}>
        <View style={[s.row, { gap: 10 }]}>
          <ShieldCheck size={22} color={colors.blueDark} />
          <View style={{ flex: 1 }}>
            <Text style={s.heading}>策略与身份</Text>
            <Text style={s.small}>
              {policyVersion} · 执行器 {providerLabel(provider)}
            </Text>
          </View>
        </View>
        <Text style={s.small}>
          只读自动放行 · 私有写入合批 · 对外动作逐条审批 · 不可逆操作强制审批
        </Text>
        <Text style={s.small}>
          自主外网权限：{" "}
          {autonomy.egressRevoked ? "已撤销，因为不可信内容影响了当前 Agent" : "可用"}
        </Text>
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button small onPress={() => void evaluate()}>
            评估示例动作
          </Button>
          {autonomy.egressRevoked ? (
            <Button small primary icon={Check} onPress={() => void restore()}>
              恢复外网权限
            </Button>
          ) : null}
        </View>
        {risk && (
          <Text style={s.text}>
            结论：{levelLabel(risk.level)} → {decisionLabel(risk.decision)}（
            {risk.reasons.map(localizeError).join("；")}）
          </Text>
        )}
        <ErrorNotice error={error} />
      </Card>
      <Card style={{ gap: 10 }}>
        <Text style={s.heading}>凭据代理</Text>
        <Text style={s.small}>密钥只发送一次到 Go 服务，加密保存，之后不会返回到此页面。</Text>
        <Field
          label="允许的目标域名"
          value={credentialTarget}
          onChangeText={setCredentialTarget}
          autoCapitalize="none"
        />
        <Field
          label="API Key 或 Bearer Token"
          value={credentialSecret}
          onChangeText={setCredentialSecret}
          secureTextEntry
          autoCapitalize="none"
        />
        <Button
          small
          primary
          busy={busy}
          disabled={!credentialTarget || !credentialSecret}
          onPress={() => void saveCredential()}
        >
          加密保存凭据
        </Button>
        {!!credentialId && (
          <Text selectable style={s.small}>
            凭据 ID：{credentialId}
          </Text>
        )}
      </Card>
      <Text style={s.heading}>操作归因审计</Text>
      {auditBatches.map((batch) => (
        <Card key={batch.id} style={{ gap: 5, backgroundColor: colors.sky }}>
          <Text style={s.text}>
            私有写入批次 · {batch.item_count} 个动作 · {originLabel(batch.origin)}
          </Text>
          <Text style={s.small}>
            {batch.agent_id} · {batch.policy_version}
          </Text>
          <Text style={s.small}>{(batch.action_summary || []).map(actionLabel).join("、")}</Text>
          <Text selectable style={s.small}>
            追踪 ID：{batch.trace_id} · {zhDateTime(batch.first_event_at)} —{" "}
            {zhDateTime(batch.last_event_at)}
          </Text>
        </Card>
      ))}
      {audit.map((item) => (
        <Card key={item.id} style={{ gap: 5 }}>
          <Text style={s.text}>{actionLabel(item.action)}</Text>
          <Text style={s.small}>
            {originLabel(item.origin)} · {resultLabel(item.result)} ·{" "}
            {item.resource.startsWith("machine:")
              ? `电脑（${item.resource.slice("machine:".length)}）`
              : item.resource}
          </Text>
          <Text selectable style={s.small}>
            追踪 ID：{item.trace_id}
          </Text>
        </Card>
      ))}
      {!audit.length && (
        <Empty
          icon={ShieldCheck}
          title="还没有可归因操作"
          detail="完成的电脑与出口动作会显示在这里。"
        />
      )}
    </View>
  );
}
