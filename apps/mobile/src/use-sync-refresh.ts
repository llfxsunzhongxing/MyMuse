import { useEffect } from "react";
import { Platform } from "react-native";

export type SyncRefreshFilter = (type: string) => boolean;

export function useSyncRefresh(refresh: () => void | Promise<void>, filter?: SyncRefreshFilter) {
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const listener = (event: Event) => {
      const type = (event as CustomEvent<{ type?: unknown }>).detail?.type;
      if (filter && (typeof type !== "string" || !filter(type))) return;
      void refresh();
    };
    window.addEventListener("mymuse:sync", listener);
    return () => window.removeEventListener("mymuse:sync", listener);
  }, [filter, refresh]);
}
