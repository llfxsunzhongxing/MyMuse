import {
  Archive,
  CalendarDays,
  FileText,
  MessageCircle,
  Monitor,
  Plus,
  RefreshCw,
  Settings2,
} from "lucide-react-native";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import type { ConversationThread, ConversationThreadPage } from "../../../packages/domain/src/chat";
import { Button, colors, DynamicContent, ErrorNotice, Field, LinkRow, Sheet, s } from "./ui";
import { useWorkspace } from "./workspace";

const ThreadContext = createContext<{
  selection?: ConversationThread;
  visited: ConversationThread[];
  main?: ConversationThread;
  threads: ConversationThread[];
  archivedView: boolean;
  loading: boolean;
  mutating: boolean;
  error: string;
  nextCursor?: string;
  select: (thread: ConversationThread) => void;
  updateThread: (thread: ConversationThread) => void;
  start: () => Promise<ConversationThread | undefined>;
  rename: (id: string, name: string) => Promise<void>;
  archive: (id: string, archived: boolean) => Promise<void>;
  setArchivedView: (archived: boolean) => void;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  claimPrompt: (id: number) => boolean;
} | null>(null);

export function ThreadsProvider({ children }: { children: ReactNode }) {
  const { navigate, api } = useWorkspace();
  const handledPrompt = useRef(0);
  const [selection, setSelection] = useState<ConversationThread>();
  const [visited, setVisited] = useState<ConversationThread[]>([]);
  const [main, setMain] = useState<ConversationThread>();
  const [threads, setThreads] = useState<ConversationThread[]>([]);
  const [archivedView, setArchivedView] = useState(false);
  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState("");
  const [nextCursor, setNextCursor] = useState<string>();
  const initialized = useRef(false);

  const fetchPage = useCallback(
    async (archived: boolean, cursor?: string, silent = false) => {
      if (!silent) setLoading(true);
      try {
        const query = new URLSearchParams({
          archived: String(archived),
          limit: "20",
        });
        if (cursor) query.set("cursor", cursor);
        const page = await api.request<ConversationThreadPage>(
          `/api/chat/threads?${query.toString()}`,
        );
        setMain(page.main);
        setThreads((current) => (cursor ? [...current, ...page.threads] : page.threads));
        setVisited((items) =>
          items.map((item) => page.threads.find((thread) => thread.id === item.id) ?? item),
        );
        setNextCursor(page.nextCursor);
        if (!initialized.current) {
          initialized.current = true;
          setSelection(page.main);
          setVisited([page.main]);
        } else if (!cursor) {
          setSelection((current) => {
            if (!current || current.isMain) return page.main;
            return page.threads.find((thread) => thread.id === current.id) ?? current;
          });
        }
        setError("");
        return page;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void fetchPage(archivedView).catch(() => {});
  }, [archivedView, fetchPage]);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string }>).detail;
      if (!detail?.type?.startsWith("chat.thread.")) return;
      void fetchPage(archivedView, undefined, true).catch(() => {});
      if (detail.type === "chat.thread.messages")
        window.dispatchEvent(new CustomEvent("mymuse:chat-thread", { detail }));
    };
    window.addEventListener("mymuse:sync", listener);
    return () => window.removeEventListener("mymuse:sync", listener);
  }, [archivedView, fetchPage]);

  const select = useCallback(
    (thread: ConversationThread) => {
      setSelection(thread);
      setVisited((items) =>
        items.some((item) => item.id === thread.id)
          ? items.map((item) => (item.id === thread.id ? thread : item))
          : [...items, thread],
      );
      navigate("chat");
    },
    [navigate],
  );

  const replaceThread = useCallback((thread: ConversationThread) => {
    setThreads((items) => items.map((item) => (item.id === thread.id ? thread : item)));
    setVisited((items) => items.map((item) => (item.id === thread.id ? thread : item)));
    setSelection((current) => (current?.id === thread.id ? thread : current));
  }, []);

  const start = useCallback(async () => {
    setMutating(true);
    setError("");
    try {
      const thread = await api.request<ConversationThread>("/api/chat/threads", {});
      if (!archivedView) setThreads((items) => [thread, ...items]);
      else setArchivedView(false);
      select(thread);
      return thread;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return undefined;
    } finally {
      setMutating(false);
    }
  }, [api, archivedView, select]);

  const rename = useCallback(
    async (id: string, name: string) => {
      setMutating(true);
      setError("");
      try {
        replaceThread(
          await api.request<ConversationThread>(`/api/chat/threads/${id}`, { name }, "PATCH"),
        );
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        setMutating(false);
      }
    },
    [api, replaceThread],
  );

  const archive = useCallback(
    async (id: string, archived: boolean) => {
      setMutating(true);
      setError("");
      try {
        await api.request<ConversationThread>(`/api/chat/threads/${id}`, { archived }, "PATCH");
        setThreads((items) => items.filter((thread) => thread.id !== id));
        if (selection?.id === id && main) select(main);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        setMutating(false);
      }
    },
    [api, main, select, selection?.id],
  );

  const refresh = useCallback(async () => {
    await fetchPage(archivedView);
  }, [archivedView, fetchPage]);

  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    await fetchPage(archivedView, nextCursor, true);
  }, [archivedView, fetchPage, nextCursor]);

  return (
    <ThreadContext.Provider
      value={{
        claimPrompt: (id) => {
          if (handledPrompt.current === id) return false;
          handledPrompt.current = id;
          return true;
        },
        selection,
        visited,
        main,
        threads,
        archivedView,
        loading,
        mutating,
        error,
        nextCursor,
        select,
        updateThread: replaceThread,
        start,
        rename,
        archive,
        setArchivedView,
        refresh,
        loadMore,
      }}
    >
      {children}
    </ThreadContext.Provider>
  );
}

export function useMuseThread() {
  const context = useContext(ThreadContext);
  if (!context) throw new Error("会话服务暂不可用");
  return context;
}

export function ThreadsSheet({ onClose }: { onClose: () => void }) {
  const {
    selection,
    main,
    threads,
    archivedView,
    loading,
    mutating,
    error,
    nextCursor,
    select,
    start,
    rename,
    archive,
    setArchivedView,
    refresh,
    loadMore,
  } = useMuseThread();
  const { workspace, open, navigate } = useWorkspace();
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");

  function go(section: "calendar" | "files" | "apps") {
    onClose();
    navigate(section);
  }

  return (
    <Sheet
      title="MyMuse"
      subtitle={workspace.mode === "sample" ? "你的工作区" : workspace.profile.name}
      onClose={onClose}
    >
      <View style={{ gap: 14 }}>
        <LinkRow
          icon={MessageCircle}
          title="主对话"
          detail="固定保存的总协调会话"
          onPress={() => {
            if (main) select(main);
            onClose();
          }}
        />
        <Button
          primary
          icon={Plus}
          busy={mutating}
          onPress={() => {
            void start().then((thread) => {
              if (thread) onClose();
            });
          }}
        >
          新建侧边会话
        </Button>
        <View style={[s.between, { marginTop: 12 }]}>
          <Text style={s.heading}>侧边会话</Text>
          <Button small onPress={() => setArchivedView(!archivedView)}>
            {archivedView ? "显示进行中" : "已归档"}
          </Button>
        </View>
        {loading && <ActivityIndicator color={colors.blueDark} />}
        <ErrorNotice error={error} />
        {!!error && (
          <Button small onPress={() => void refresh().catch(() => {})}>
            重试会话
          </Button>
        )}
        {!loading &&
          threads.map((thread) => (
            <DynamicContent
              key={thread.id}
              style={{
                paddingVertical: 12,
                borderBottomWidth: 1,
                borderBottomColor: colors.line,
                gap: 10,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开会话：${thread.name}`}
                accessibilityState={{ selected: selection?.id === thread.id }}
                disabled={archivedView}
                onPress={() => {
                  select(thread);
                  onClose();
                }}
                style={[s.row, { gap: 10 }]}
              >
                <MessageCircle size={19} color={colors.text} />
                <Text style={[s.text, { flex: 1 }]}>{thread.name}</Text>
              </Pressable>
              {editing === thread.id && (
                <Field label="会话名称" value={name} onChangeText={setName} />
              )}
              <View style={[s.row, { gap: 8 }]}>
                {!archivedView && (
                  <Button
                    small
                    disabled={mutating || (editing === thread.id && !name.trim())}
                    onPress={() => {
                      if (editing === thread.id) {
                        void rename(thread.id, name.trim()).then(() => setEditing(undefined));
                      } else {
                        setEditing(thread.id);
                        setName(thread.name);
                      }
                    }}
                  >
                    {editing === thread.id ? "保存名称" : "重命名"}
                  </Button>
                )}
                <Button
                  small
                  icon={Archive}
                  disabled={mutating}
                  onPress={() => void archive(thread.id, !archivedView).catch(() => {})}
                >
                  {archivedView ? "恢复" : "归档"}
                </Button>
              </View>
            </DynamicContent>
          ))}
        {!loading && !error && !threads.length && (
          <Text style={s.muted}>
            {archivedView ? "没有已归档的会话。" : "每个侧边会话保存独立消息、任务和历史记忆。"}
          </Text>
        )}
        {!!nextCursor && (
          <Button small busy={loading} onPress={() => void loadMore().catch(() => {})}>
            加载更多会话
          </Button>
        )}
        <Text style={s.small}>稳定偏好作为共享背景；任务和历史记忆只进入所属会话。</Text>
        <View style={s.divider} />
        <LinkRow
          icon={Plus}
          title="委派任务"
          detail="计划、文档或后台工作"
          onPress={() => {
            onClose();
            open({ type: "delegate" });
          }}
        />
        <LinkRow
          icon={Monitor}
          title="Agent 电脑"
          detail="浏览器、会话和文档"
          onPress={() => {
            onClose();
            open({ type: "computer" });
          }}
        />
        <LinkRow icon={CalendarDays} title="日历" onPress={() => go("calendar")} />
        <LinkRow title="文件" icon={FileText} onPress={() => go("files")} />
        <LinkRow icon={Settings2} title="设置" onPress={() => go("apps")} />
        <Button small icon={RefreshCw} onPress={() => void refresh().catch(() => {})}>
          刷新工作区
        </Button>
      </View>
    </Sheet>
  );
}
