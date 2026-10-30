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
  const delays = options.delays ?? defaultDelays;
  let failure: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      failure = error;
      if (attempt >= delays.length) break;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw failure;
}
