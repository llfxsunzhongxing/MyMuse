import { useEffect } from "react";
import { AppState, Platform } from "react-native";

export type SyncRefreshFilter = (type: string) => boolean;

export function useSyncRefresh(refresh: () => void | Promise<void>, filter?: SyncRefreshFilter) {
  useEffect(() => {
    if (Platform.OS !== "web") {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") void refresh();
      });
      return () => subscription.remove();
    }
    if (typeof window === "undefined") return;
    const listener = (event: Event) => {
      if (event.type === "mymuse:resync") {
        void refresh();
        return;
      }
      const type = (event as CustomEvent<{ type?: unknown }>).detail?.type;
      if (filter && (typeof type !== "string" || !filter(type))) return;
      void refresh();
    };
    window.addEventListener("mymuse:sync", listener);
    window.addEventListener("mymuse:resync", listener);
    return () => {
      window.removeEventListener("mymuse:sync", listener);
      window.removeEventListener("mymuse:resync", listener);
    };
  }, [filter, refresh]);
}
