import { AppError } from "../../apps/server/src/errors.ts";
import { BackgroundLockError } from "../../apps/server/src/memory-write-queue.ts";

// Failed stream-mode cells have no completed report. Keep a bounded diagnostic
// on stderr without recording the exception text, SQL, query or user scope.
function category(error: unknown) {
  if (error instanceof BackgroundLockError)
    return error.phase === "scope" ? "scope-lock" : "transaction-lock";
  if (error instanceof AppError) {
    if (error.status === 503 && error.message === "等待数据库连接超时，稍后重试。")
      return "pool-wait";
    if (error.status === 503 && error.message === "等待记忆写入超时，稍后重试。")
      return "queue-wait";
    if (error.status === 503 && error.message === "后台记忆写入队列已满，稍后重试。")
      return "queue-full";
    return "application";
  }
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  switch (code) {
    case "57014":
      return "query-canceled";
    case "40P01":
      return "deadlock";
    case "40001":
      return "serialization";
    case "55P03":
      return "lock";
    case "ECONNRESET":
    case "ECONNREFUSED":
    case "ETIMEDOUT":
      return "connection";
    default:
      return "unknown";
  }
}

export function failureRecorder() {
  const buckets = new Map<string, { count: number; maxMs: number }>();
  return {
    record(operation: "read" | "write" | "consumer", error: unknown, duration: number) {
      const key = operation + "/" + category(error);
      const entry = buckets.get(key) ?? { count: 0, maxMs: 0 };
      entry.count++;
      entry.maxMs = Math.max(entry.maxMs, Math.round(duration));
      buckets.set(key, entry);
    },
    summary() {
      return Object.fromEntries([...buckets].map(([key, value]) => [key, { ...value }]));
    },
  };
}
