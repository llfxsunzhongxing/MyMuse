import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
export const budget = new AsyncLocalStorage<AbortSignal>();
export function childSignal(ms: number, parent?: AbortSignal) {
  const signals = [AbortSignal.timeout(ms)];
  const task = budget.getStore();
  if (task) signals.push(task);
  if (parent) signals.push(parent);
  return AbortSignal.any(signals);
}
// Reads only. Never replay requests that could commit an external effect.
export async function readConnector(
  url: string,
  init: { signal: AbortSignal; headers?: HeadersInit; redirect?: RequestRedirect },
  send = fetch,
) {
  for (let attempt = 0; ; attempt++) {
    init.signal.throwIfAborted();
    let wait = 150 * 2 ** attempt + Math.floor(Math.random() * 80);
    try {
      const response = await send(url, { redirect: "error", ...init, method: "GET" });
      if (attempt >= 2 || ![429, 502, 503, 504].includes(response.status)) return response;
      const retry = response.headers.get("retry-after");
      if (retry) {
        const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        if (ms > 30000) return response;
        if (Number.isFinite(ms)) wait = Math.max(wait, ms);
      }
      await response.body?.cancel();
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof TypeError) ||
        !["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(
          String((error.cause as { code?: string })?.code),
        )
      )
        throw error;
    }
    await delay(wait, undefined, { signal: init.signal });
  }
}
