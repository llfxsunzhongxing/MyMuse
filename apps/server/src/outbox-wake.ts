import type { Store } from "./db.ts";

// A wake-up has no payload and carries no ordering, ownership or lease rights.
// The transactional outbox is still authoritative, including after a restart,
// across connections, and for work that becomes due as the clock advances.
const listeners = new WeakMap<Store, Set<() => void>>();

export function notifyCommittedFact(db: Store) {
  for (const wake of listeners.get(db) ?? []) wake();
}

// One consumer uses one waiter. Coalesce bursts into a single pending bit,
// including commits made between the scope scan and the next wait.
export function localOutboxWaiter(db: Store, signal: AbortSignal) {
  let pending = false;
  let resume: (() => void) | undefined;
  const wake = () => {
    if (resume) resume();
    else pending = true;
  };
  if (!signal.aborted) {
    const active = listeners.get(db) ?? new Set<() => void>();
    listeners.set(db, active);
    active.add(wake);
    signal.addEventListener(
      "abort",
      () => {
        active.delete(wake);
        if (!active.size) listeners.delete(db);
        resume?.();
      },
      { once: true },
    );
  }
  return (timeoutMs: number): Promise<void> => {
    if (resume) throw new Error("Outbox worker is already waiting");
    if (pending || signal.aborted) {
      pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(handle);
        resume = undefined;
        resolve();
      };
      const handle = setTimeout(done, timeoutMs);
      resume = done;
    });
  };
}
