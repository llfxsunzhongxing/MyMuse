import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AppState, Platform } from "react-native";
import type {
  AgentTask,
  AgentWorkspace,
  CreateTaskInput,
} from "../../../packages/domain/src/agent";
import { isNetworkFetchError } from "./fetch-retry";
import { useWorkspace } from "./workspace";

interface AgentContextValue {
  data?: AgentWorkspace;
  error: string;
  refresh: (options?: { silent?: boolean }) => Promise<void>;
  mutate: <T>(path: string, body: unknown) => Promise<T>;
  delegate: (input: CreateTaskInput, requestId?: string) => Promise<AgentTask>;
}
const AgentContext = createContext<AgentContextValue | null>(null);
export function AgentWorkspaceProvider({ children }: { children: ReactNode }) {
  const { api } = useWorkspace();
  const [data, setData] = useState<AgentWorkspace>();
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const refresh = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      const version = ++requestVersion.current;
      try {
        const next = await api.request<AgentWorkspace>("/api/agent");
        if (version === requestVersion.current) {
          setData(next);
          // A foreground refresh confirms app delivery, never a read or a reply.
          for (const n of next.notifications
            .filter((n) => n.topic && !n.feedback && !n.read)
            .slice(0, 3)) {
            void api
              .request("/api/agent/notifications/" + n.id + "/feedback", { feedback: "delivered" })
              .catch(() => {});
          }
          setError("");
        }
      } catch (e) {
        if (version === requestVersion.current) {
          if (!silent || !isNetworkFetchError(e))
            setError(e instanceof Error ? e.message : String(e));
        }
        throw e;
      }
    },
    [api],
  );
  useEffect(() => {
    const visible = () =>
      AppState.currentState !== "background" &&
      AppState.currentState !== "inactive" &&
      (Platform.OS !== "web" || typeof document === "undefined" || !document.hidden);
    let polling = false;
    const poll = () => {
      if (!visible() || polling) return;
      polling = true;
      void refresh({ silent: true })
        .catch(() => {})
        .finally(() => {
          polling = false;
        });
    };
    poll();
    const timer = setInterval(poll, 3000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") poll();
    });
    if (Platform.OS === "web" && typeof document !== "undefined")
      document.addEventListener("visibilitychange", poll);
    const synced = () => poll();
    if (Platform.OS === "web" && typeof window !== "undefined")
      window.addEventListener("mymuse:sync", synced);
    return () => {
      clearInterval(timer);
      subscription.remove();
      requestVersion.current++;
      if (Platform.OS === "web" && typeof document !== "undefined")
        document.removeEventListener("visibilitychange", poll);
      if (Platform.OS === "web" && typeof window !== "undefined")
        window.removeEventListener("mymuse:sync", synced);
    };
  }, [refresh]);
  const mutate = useCallback(
    async <T,>(path: string, body: unknown): Promise<T> => {
      const result = await api.request<T>(`/api/agent${path}`, body);
      // The successful mutation stays successful even if the following read fails.
      await refresh().catch(() => {});
      return result;
    },
    [api, refresh],
  );
  const delegate = useCallback(
    (input: CreateTaskInput, requestId?: string) =>
      mutate<AgentTask>("/tasks", { ...input, requestId }),
    [mutate],
  );
  return (
    <AgentContext.Provider value={{ data, error, refresh, mutate, delegate }}>
      {children}
    </AgentContext.Provider>
  );
}
export function useAgentWorkspace() {
  const context = useContext(AgentContext);
  if (!context) throw new Error("Agent workspace is unavailable");
  return context;
}
