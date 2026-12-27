import { CopilotKitProvider } from "@copilotkit/react-native/headless";
import { StatusBar } from "expo-status-bar";
import {
  Bell,
  Brain,
  CalendarDays,
  Check,
  type LucideIcon,
  Menu,
  MessageCircle,
  Monitor,
  PanelsTopLeft,
  ShieldCheck,
  Target,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { Section, Workspace } from "../../packages/domain/src";
import { AgentActivityScreen, AgentStatus, GoalsScreen } from "./src/agent-ui";
import { AgentWorkspaceProvider, useAgentWorkspace } from "./src/agent-workspace";
import { API_URL, createSession, getPublicHealth, MuseApi } from "./src/api";
import { ChatScreen, WorkspaceTools } from "./src/chat";
import { ComputerEntry } from "./src/computer";
import { ComputerDraftProvider } from "./src/computer-drafts";
import { Details } from "./src/details";
import { confirmedFeedback } from "./src/feedback-queue";
import { listenPush } from "./src/phone-push";
import {
  ComputerScreen,
  LocalCalendarScreen,
  MemoryScreen,
  SecurityScreen,
} from "./src/platform-ui";
import { ThreadsProvider, ThreadsSheet, useMuseThread } from "./src/threads";
import {
  Button,
  Card,
  colors,
  DynamicContent,
  ErrorNotice,
  Field,
  IconButton,
  Mascot,
  s,
} from "./src/ui";
import { type Detail, useWorkspace, WorkspaceContext } from "./src/workspace";

const nav: { id: Section; label: string; icon: LucideIcon }[] = [
  { id: "chat", label: "对话", icon: MessageCircle },
  { id: "activity", label: "任务", icon: PanelsTopLeft },
  { id: "goals", label: "目标", icon: Target },
  { id: "computer", label: "电脑", icon: Monitor },
  { id: "calendar", label: "日历", icon: CalendarDays },
  { id: "memory", label: "记忆", icon: Brain },
  { id: "security", label: "安全", icon: ShieldCheck },
];
const titles: Partial<Record<Section, { title: string; subtitle: string }>> = {
  activity: { title: "任务", subtitle: "查看计划、进度、审批和结果。" },
  goals: { title: "目标", subtitle: "查看长期目标、阶段排期和时间冲突。" },
  computer: { title: "电脑", subtitle: "浏览器、终端和私有文件。" },
  calendar: { title: "日历", subtitle: "本地日程与跨小时任务安排。" },
  memory: { title: "记忆", subtitle: "交接状态、来源与长期上下文。" },
  security: { title: "安全", subtitle: "身份、策略、审批与操作归因。" },
};
const usbClient = API_URL === "http://127.0.0.1:18787";
export default function App() {
  const sessionInFlight = useRef(false);
  const currentToken = useRef("");
  const { height } = useWindowDimensions();
  const [scope, setScope] = useState<string>();
  const [token, setToken] = useState("");
  const [accessKey, setAccessKey] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const connect = useCallback(async (key?: string) => {
    if (sessionInFlight.current) return;
    sessionInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const session = await createSession(key);
      if (typeof session?.token !== "string" || !session.token)
        throw Error("工作区未确认登录，请检查电脑服务。");
      currentToken.current = session.token;
      setAccessKey("");
      setScope(session.feedbackScope);
      setToken(session.token);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      sessionInFlight.current = false;
      setBusy(false);
    }
  }, []);
  const expired = useCallback((previous: string) => {
    if (currentToken.current !== previous) return;
    currentToken.current = "";
    setToken("");
    setError("登录已过期，请重新打开工作区。待同步反馈会按原工作区保留。");
    setBusy(false);
  }, []);
  const bootstrap = useCallback(async () => {
    if (sessionInFlight.current) return;
    sessionInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const health = await getPublicHealth();
      sessionInFlight.current = false;
      if (health?.ok !== true || !["live", "sample"].includes(health.mode))
        throw Error("服务未就绪，请重新检查连接。");
      if (health.mode === "sample") {
        await connect();
        return;
      }
      setBusy(false);
    } catch (e) {
      sessionInFlight.current = false;
      setError(
        usbClient
          ? "暂时连不上电脑。请检查 USB 连接和桌面上的 MyMuse 服务。"
          : e instanceof Error
            ? e.message
            : String(e),
      );
      setBusy(false);
    }
  }, [connect]);
  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      {token ? (
        <CopilotKitProvider
          runtimeUrl={`${API_URL}/api/copilotkit`}
          headers={{ Authorization: `Bearer ${token}` }}
        >
          <WorkspaceApp key={token} token={token} scope={scope} expired={expired} />
        </CopilotKitProvider>
      ) : (
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              flexGrow: 1,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 20,
              paddingVertical: height < 500 ? 12 : 24,
            }}
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
          >
            <View
              style={{
                width: "100%",
                maxWidth: 420,
                gap: height < 500 ? 10 : 18,
                alignItems: "center",
              }}
            >
              {height >= 500 && <Mascot size={72} />}
              <Text
                accessibilityRole="header"
                style={{
                  fontSize: height < 500 ? 22 : 30,
                  textAlign: "center",
                  color: colors.text,
                  letterSpacing: -0.6,
                  fontWeight: "600",
                }}
              >
                欢迎使用 MyMuse
              </Text>
              {height >= 500 && (
                <Text style={[s.muted, { textAlign: "center" }]}>
                  把对话、工具和长期任务放在一个工作区。
                </Text>
              )}
              {busy ? (
                <ActivityIndicator color={colors.blueDark} />
              ) : (
                <Card style={{ width: "100%" }}>
                  <ErrorNotice error={error} />
                  <Field
                    label="工作区访问码"
                    value={accessKey}
                    onChangeText={setAccessKey}
                    autoComplete="off"
                    spellCheck={false}
                    secureTextEntry
                    autoCorrect={false}
                    autoCapitalize="none"
                    returnKeyType="go"
                    onSubmitEditing={() => {
                      if (!busy) void connect(accessKey || undefined);
                    }}
                    placeholder={
                      API_URL === "http://127.0.0.1:18787"
                        ? "输入电脑显示的 12 位数字"
                        : "正式工作区需要填写"
                    }
                  />
                  <Button primary onPress={() => void connect(accessKey || undefined)}>
                    打开工作区
                  </Button>
                  <Text style={[s.muted, { marginTop: 15 }]}>
                    {API_URL === "http://127.0.0.1:18787"
                      ? "连接 USB 后，双击电脑上的「MyMuse 手机连接」。访问码五分钟内有效，仅能使用一次。"
                      : "演示工作区无需访问码。请确认 MyMuse 服务正在运行。"}
                  </Text>
                  {error ? (
                    <Button style={{ marginTop: 12 }} onPress={() => void bootstrap()}>
                      重新检查连接
                    </Button>
                  ) : null}
                </Card>
              )}
            </View>
          </ScrollView>
        </SafeAreaView>
      )}
    </SafeAreaProvider>
  );
}
function WorkspaceApp({
  token,
  scope,
  expired,
}: {
  token: string;
  scope?: string;
  expired: (token: string) => void;
}) {
  const api = useMemo(
    () => new MuseApi(token, scope, () => expired(token)),
    [token, scope, expired],
  );
  const [workspace, setWorkspace] = useState<Workspace>();
  const [section, setSection] = useState<Section>("chat");
  const [detail, setDetail] = useState<Detail>();
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState<{ id: number; text: string }>();
  const refresh = useCallback(async () => {
    const snapshot = await api.request<Workspace>("/api/workspace");
    setWorkspace(snapshot);
    setError("");
  }, [api]);
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
  }, [refresh]);
  useEffect(() => {
    let disposed = false;
    if (Platform.OS !== "web") return;
    let streamController = new AbortController();
    let cursor = 0;
    let wasOffline = !navigator.onLine;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      if (disposed) return;
      // A browser that goes Offline can leave the old fetch hanging. Replace it on recovery.
      streamController.abort();
      const active = new AbortController();
      streamController = active;
      try {
        await api.streamSync(cursor, active.signal, (event) => {
          if (event.sequence <= cursor) return;
          cursor = Math.max(cursor, event.sequence);
          void refresh().catch(() => {});
          if (typeof window !== "undefined")
            window.dispatchEvent(new CustomEvent("mymuse:sync", { detail: event }));
        });
        if (!disposed && !active.signal.aborted) retry = setTimeout(() => void connect(), 1200);
      } catch {
        if (!disposed && !active.signal.aborted) retry = setTimeout(() => void connect(), 1200);
      }
    };
    const reconnect = () => {
      if (disposed) return;
      if (retry) clearTimeout(retry);
      void refresh().catch(() => {});
      window.dispatchEvent(new CustomEvent("mymuse:resync"));
      void connect();
    };
    const offline = () => {
      wasOffline = true;
    };
    const start = async () => {
      try {
        // Start at the server's current cursor. Replaying the full event history
        // on every tab open would turn sync into a burst of redundant API calls.
        const state = await api.request<{ cursor: number }>("/api/state");
        cursor = Math.max(cursor, Number(state.cursor) || 0);
        await connect();
      } catch {
        if (!disposed) retry = setTimeout(() => void start(), 1200);
      }
    };
    const visibility = () => {
      if (!document.hidden) reconnect();
    };
    const checkCursor = async () => {
      if (disposed) return;
      if (!navigator.onLine) {
        wasOffline = true;
        return;
      }
      if (wasOffline) {
        wasOffline = false;
        reconnect();
        return;
      }
      try {
        const state = await api.request<{ cursor: number }>("/api/state");
        if (Number(state.cursor) > cursor) reconnect();
      } catch {
        // The regular reconnect loop will retry when the service is reachable again.
      }
    };
    const cursorTimer = setInterval(() => void checkCursor(), 4000);
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visibility);
    void start();
    return () => {
      disposed = true;
      streamController.abort();
      if (retry) clearTimeout(retry);
      clearInterval(cursorTimer);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [api, refresh]);
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh().catch((e) => setError(String(e)));
    });
    return () => listener.remove();
  }, [refresh]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const queue = api.feedback;
    if (!queue) return;
    let stopped = false;
    let controller: AbortController | undefined;
    const sync = () => {
      if (stopped || AppState.currentState === "background" || AppState.currentState === "inactive")
        return;
      void queue
        .flush(
          async (body) => {
            if (stopped) throw Error("closed");
            controller = new AbortController();
            const timer = setTimeout(() => controller?.abort(), 12000);
            try {
              const res = await api.request(
                body.action === "done" ? "/api/personal/commitment" : "/api/personal/push",
                body,
                "POST",
                controller.signal,
              );
              if (stopped || !confirmedFeedback(body, res)) throw Error("missing confirmation");
            } finally {
              clearTimeout(timer);
            }
          },
          (body, result) => {
            if (!stopped && body.action === "done")
              setToast(
                result === "saved"
                  ? "已同步完成，后续提醒已停止"
                  : result === "expired"
                    ? "离线记录已超过七天，请重新确认"
                    : "任务已变更，请核对最新日程",
              );
          },
        )
        .catch(() => {
          if (!stopped) setToast("无法更新本机反馈记录，请重新连接并核对");
        });
    };
    const unsubscribe = queue.subscribe(sync);
    const listener = AppState.addEventListener("change", (s) => {
      if (s === "active") sync();
    });
    const timer = setInterval(sync, 15000);
    sync();
    return () => {
      stopped = true;
      controller?.abort();
      clearInterval(timer);
      listener.remove();
      unsubscribe();
    };
  }, [api]);
  const navigate = useCallback(
    (next: Section) =>
      setSection(next === "today" ? "chat" : next === "connections" ? "apps" : next),
    [],
  );
  useEffect(
    () =>
      listenPush(
        api,
        () => {
          setDetail(undefined);
          navigate("memory");
        },
        () => setToast("点击回执暂未保存，请连接电脑后切回应用重试。"),
      ),
    [api, navigate],
  );
  const open = useCallback((next: Detail) => setDetail(next), []);
  const close = useCallback(() => setDetail(undefined), []);
  const ask = useCallback((text: string) => {
    setPrompt({ id: Date.now(), text });
    setSection("chat");
  }, []);
  if (!workspace)
    return (
      <SafeAreaView
        style={{
          flex: 1,
          backgroundColor: colors.canvas,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 18,
        }}
      >
        <Mascot size={56} />
        {error ? (
          <>
            <ErrorNotice error={error} />
            <Button onPress={() => void refresh().catch((e) => setError(String(e)))}>
              重新连接
            </Button>
          </>
        ) : (
          <>
            <ActivityIndicator color={colors.blueDark} />
            <Text style={s.muted}>正在打开工作区…</Text>
          </>
        )}
      </SafeAreaView>
    );
  return (
    <WorkspaceContext.Provider
      value={{ workspace, api, section, navigate, refresh, open, close, notify: setToast, ask }}
    >
      <AgentWorkspaceProvider>
        <ComputerDraftProvider key={token}>
          <ThreadsProvider>
            <WorkspaceShell
              detail={detail}
              toast={toast}
              clearToast={() => setToast("")}
              error={error}
              prompt={prompt}
            />
          </ThreadsProvider>
        </ComputerDraftProvider>
      </AgentWorkspaceProvider>
    </WorkspaceContext.Provider>
  );
}
function WorkspaceShell({
  detail,
  toast,
  clearToast,
  error,
  prompt,
}: {
  detail?: Detail;
  toast: string;
  clearToast: () => void;
  error: string;
  prompt?: { id: number; text: string };
}) {
  const { workspace, section, navigate, open } = useWorkspace();
  const { data } = useAgentWorkspace();
  const {
    selection,
    visited,
    main,
    loading: threadsLoading,
    error: threadsError,
    refresh: retryThreads,
  } = useMuseThread();
  const [threadsOpen, setThreadsOpen] = useState(false);
  const { width, height } = useWindowDimensions();
  const desktop = width >= 900;
  const pending =
    (data?.notifications.filter((n) => !n.read).length || 0) +
    workspace.actions.filter((a) => a.status === "awaiting_review").length;
  const activeTask =
    data?.tasks.find(
      (task) => task.status === "waiting_approval" || task.status === "waiting_input",
    ) || data?.tasks.find((task) => task.status === "running");
  const agentName = data?.identity.name || "MyMuse";
  const status = activeTask
    ? activeTask.status === "waiting_approval"
      ? `等待审批 · ${activeTask.title}`
      : activeTask.status === "waiting_input"
        ? `需要你的确认 · ${activeTask.title}`
        : activeTask.plan.find((step) => step.status === "running")?.title || activeTask.title
    : data?.tasks.some((task) => task.status === "queued")
      ? "正在领取下一项任务…"
      : "随时可以开始";
  const title = titles[section] || titles.computer;
  const Screen =
    section === "goals"
      ? GoalsScreen
      : section === "calendar"
        ? LocalCalendarScreen
        : section === "computer"
          ? ComputerScreen
          : section === "memory"
            ? MemoryScreen
            : section === "security"
              ? SecurityScreen
              : AgentActivityScreen;
  return (
    <>
      <WorkspaceTools />
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }} edges={["top", "bottom"]}>
        <View style={{ flex: 1, width: "100%", maxWidth: 760, alignSelf: "center" }}>
          <View
            style={{
              height: desktop ? 146 : height < 510 ? 94 : 112,
              paddingTop: desktop ? 14 : 2,
              marginHorizontal: 20,
            }}
          >
            <View style={{ position: "absolute", left: 0, top: 16 }}>
              <IconButton icon={Menu} label="打开会话和菜单" onPress={() => setThreadsOpen(true)} />
            </View>
            <View pointerEvents="box-none" style={{ alignItems: "center", gap: 1 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开 ${agentName} 的任务和审批`}
                onPress={() => navigate("activity")}
                style={({ pressed }) => ({
                  alignItems: "center",
                  maxWidth: "70%",
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <Mascot size={desktop ? 58 : 49} variant={data?.identity.avatar} />
                <Text
                  style={{
                    fontSize: 16,
                    fontWeight: "600",
                    color: colors.text,
                    letterSpacing: -0.4,
                  }}
                >
                  {agentName}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 11, color: colors.muted, marginBottom: 6 }}
                >
                  {status}
                </Text>
              </Pressable>
              {section === "chat" && <ComputerEntry />}
            </View>
            <View style={{ position: "absolute", right: 0, top: 16 }}>
              <IconButton
                icon={Bell}
                label={`通知，${pending} 条未读或待处理`}
                onPress={() => open({ type: "notifications" })}
              />
              {pending > 0 && (
                <View
                  pointerEvents="none"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 4,
                    position: "absolute",
                    top: 7,
                    right: 9,
                    backgroundColor: colors.blueDark,
                  }}
                />
              )}
            </View>
          </View>
          <View style={{ flex: 1, minHeight: 0 }}>
            {section !== "chat" && (
              <ScrollView
                key={section}
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{
                  paddingHorizontal: desktop ? 42 : width < 380 ? 14 : 20,
                  paddingBottom: 28,
                }}
                keyboardShouldPersistTaps="handled"
              >
                <Text
                  accessibilityRole="header"
                  style={[s.title, { fontSize: 25, marginBottom: 16 }]}
                >
                  {title?.title}
                </Text>
                <ErrorNotice error={error} />
                <Screen />
              </ScrollView>
            )}
            <View
              style={{
                display: section === "chat" ? "flex" : "none",
                flex: 1,
                paddingHorizontal: desktop ? 42 : 17,
              }}
            >
              <AgentStatus />
              <ErrorNotice error={threadsError} />
              {threadsError ? (
                <Button onPress={() => void retryThreads().catch(() => {})}>重试会话</Button>
              ) : threadsLoading ? (
                <ActivityIndicator color={colors.blueDark} />
              ) : null}
              {!threadsLoading && selection && selection.id !== main?.id && (
                <DynamicContent>
                  <Text style={[s.small, { textAlign: "center", marginBottom: 8 }]}>
                    {selection.name}
                  </Text>
                </DynamicContent>
              )}
              {visited.map((thread) => (
                <View
                  key={thread.id}
                  style={{ display: selection?.id === thread.id ? "flex" : "none", flex: 1 }}
                >
                  <ChatScreen
                    thread={thread}
                    active={section === "chat" && selection?.id === thread.id}
                    prompt={selection?.id === thread.id ? prompt : undefined}
                  />
                </View>
              ))}
            </View>
          </View>
          <View
            style={{
              paddingHorizontal: Math.max(0, Math.min(22, (width - 348) / 2)),
              paddingTop: 8,
              paddingBottom: desktop ? 22 : 7,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                width: "100%",
                maxWidth: 370,
                paddingVertical: 4,
                paddingHorizontal: width < 348 ? 2 : 5,
                backgroundColor: "#FFF",
                borderRadius: 40,
                shadowColor: "#132631",
                shadowOffset: { width: 0, height: 2 },
                shadowOpacity: 0.07,
                shadowRadius: 18,
                elevation: 3,
                borderWidth: 1,
                borderColor: "#F8F8F8",
              }}
            >
              {nav.map((item) => {
                const active = section === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected: active }}
                    onPress={() => navigate(item.id)}
                    style={{
                      flex: 1,
                      height: 48,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? "#F0F1F2" : "transparent",
                      borderRadius: 28,
                    }}
                  >
                    <item.icon size={23} strokeWidth={1.8} color={colors.text} />
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
        {!!toast && (
          <View
            pointerEvents="box-none"
            style={{ position: "absolute", bottom: 94, left: 20, right: 20, alignItems: "center" }}
          >
            <View
              style={[
                s.row,
                {
                  gap: 10,
                  padding: 14,
                  backgroundColor: colors.text,
                  borderRadius: 20,
                  maxWidth: 560,
                },
              ]}
            >
              <Check size={16} color={colors.blue} />
              <Text
                accessibilityLiveRegion="polite"
                style={{ color: "#FFF", fontSize: 14, flexShrink: 1 }}
              >
                {toast}
              </Text>
              <Pressable
                accessibilityRole="button"
                hitSlop={10}
                accessibilityLabel="关闭通知"
                onPress={clearToast}
              >
                <X size={16} color="#FFF" />
              </Pressable>
            </View>
          </View>
        )}
        {threadsOpen && <ThreadsSheet onClose={() => setThreadsOpen(false)} />}
        {detail && (
          <Details
            key={
              detail.type === "task"
                ? detail.taskId
                : detail.type === "file"
                  ? detail.file.id
                  : detail.type === "browser"
                    ? detail.browser.id
                    : detail.type === "mail"
                      ? detail.mail.id
                      : detail.type === "review"
                        ? detail.action.id
                        : detail.type === "email"
                          ? JSON.stringify(detail.draft)
                          : detail.type === "event"
                            ? detail.event?.id || "event-new"
                            : detail.type
            }
            detail={detail}
          />
        )}
      </SafeAreaView>
    </>
  );
}
