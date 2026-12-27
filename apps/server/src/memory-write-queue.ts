import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

// Only for background work that re-reads its own inputs when admitted.
// This is process-local load control, not a lock around an external call.
// Persisted version checks remain mandatory, including across processes.
const waiting = new WeakMap<Store, Map<string, Array<() => void>>>();
export const memoryAdmissionMs = 5_000;
const maxWaiting = 63;
const queueTimeout = () => new AppError("等待记忆写入超时，稍后重试。", 503);

// Preserve the user-facing 503 while distinguishing a PostgreSQL lock
// timeout from an expired waiter. Never expose SQL text or scope IDs.
export class BackgroundLockError extends AppError {
  constructor(readonly phase: "scope" | "transaction") {
    super("等待记忆写入超时，稍后重试。", 503);
  }
}

export async function coordinateMemoryWrite<T>(
  db: Store,
  owner: string,
  agentId: string,
  work: () => Promise<T>,
): Promise<T> {
  let users = waiting.get(db);
  if (!users) {
    users = new Map();
    waiting.set(db, users);
  }
  const key = JSON.stringify([owner, agentId]);
  const current = users.get(key);
  const queue = current ?? [];
  const deadline = current ? performance.now() + memoryAdmissionMs : undefined;
  if (current) {
    if (queue.length >= maxWaiting) throw new AppError("后台记忆写入队列已满，稍后重试。", 503);
    await new Promise<void>((resolve, reject) => {
      const admit = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const i = queue.indexOf(admit);
        if (i < 0) return;
        queue.splice(i, 1);
        reject(queueTimeout());
      }, memoryAdmissionMs);
      queue.push(admit);
    });
  } else users.set(key, queue);
  try {
    // A timer can run late while promise continuations keep the event loop busy.
    // Recheck at admission, inside the release path, so the next waiter still runs.
    if (deadline !== undefined && performance.now() >= deadline) throw queueTimeout();
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else users.delete(key);
  }
}
