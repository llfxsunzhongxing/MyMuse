const defaultDelays = [250, 750];

export function isNetworkFetchError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "TypeError" &&
    /fetch|load failed|network request failed/i.test(error.message)
  );
}

/** Retry only idempotent reads that fail before receiving a response. */
export async function fetchWithNetworkRetry(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  options: {
    fetchImpl?: typeof fetch;
    delays?: number[];
  } = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const delays =
    (init?.method ?? "GET").toUpperCase() === "GET" ? (options.delays ?? defaultDelays) : [];
  let failure: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (init?.signal?.aborted) throw cancelled();
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (init?.signal?.aborted || !isNetworkFetchError(error)) throw error;
      failure = error;
      if (attempt >= delays.length) break;
      await pause(delays[attempt], init?.signal);
    }
  }
  throw failure;
}

function cancelled() {
  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

function pause(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(cancelled());
    }
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

// Bound both response headers and body, including on transports which ignore abort.
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  if (parent?.aborted) throw cancelled();
  const controller = new AbortController();
  let rejectGate!: (reason: Error) => void;
  const gate = new Promise<never>((_, reject) => {
    rejectGate = reject;
  });
  const stop = (error: Error) => {
    rejectGate(error);
    controller.abort();
  };
  const onCancel = () => stop(cancelled());
  parent?.addEventListener("abort", onCancel, { once: true });
  const timer = setTimeout(() => {
    const e = new Error("连接超时，请检查电脑服务和 USB 连接后重试。");
    e.name = "TimeoutError";
    stop(e);
  }, ms);
  try {
    return await Promise.race([gate, work(controller.signal)]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onCancel);
  }
}

export function accessCode(raw: string) {
  // Only normalize a grouped 12-digit USB code. A permanent passphrase may contain spaces.
  const normalized = raw
    .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
    .replace(/\s/g, "");
  return /^\d{12}$/.test(normalized) ? normalized : raw;
}
