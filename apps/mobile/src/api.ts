import { Platform } from "react-native";
import { readApiPayload } from "./api-response";
import { feedbackStore } from "./feedback-store";
import { accessCode, fetchWithNetworkRetry, withDeadline } from "./fetch-retry";

export const API_URL = (
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "android" ? "http://10.0.2.2:8787" : "http://localhost:8787")
).replace(/\/$/, "");

export class MuseApi {
  readonly feedback: ReturnType<typeof feedbackStore>;
  constructor(
    readonly token: string,
    scope?: string,
    private readonly expired?: () => void,
  ) {
    this.feedback = feedbackStore(scope);
  }
  async request<T>(
    path: string,
    body?: unknown,
    method?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const traceId = Array.from({ length: 32 }, () =>
      Math.floor(Math.random() * 16).toString(16),
    ).join("");
    const requestMethod = method ?? (body === undefined ? "GET" : "POST");
    const requestInit: RequestInit = {
      method: requestMethod,
      signal,
      headers: {
        Authorization: `Bearer ${this.token}`,
        traceparent: `00-${traceId}-${"1".repeat(16)}-01`,
        "X-Trace-Id": traceId,
        ...(body === undefined || body instanceof FormData
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    };
    const send = async (child?: AbortSignal) => {
      const init = { ...requestInit, signal: child };
      const response =
        requestMethod === "GET"
          ? await fetchWithNetworkRetry(`${API_URL}${path}`, init)
          : await fetch(`${API_URL}${path}`, init);
      if (response.status === 401 && !child?.aborted) this.expired?.();
      return readApiPayload<T>(response);
    };
    return path.startsWith("/api/personal") || path === "/api/workspace"
      ? withDeadline(
          send,
          path.includes("sent-review") || path.includes("suggest") ? 45000 : 15000,
          signal,
        )
      : send(signal);
  }
  url(path: string) {
    return path.startsWith("http") ? path : `${API_URL}${path}`;
  }
  async streamSync(
    after: number,
    signal: AbortSignal,
    onEvent: (event: { sequence: number; type: string }) => void,
  ) {
    const response = await fetch(`${API_URL}/api/sync?after=${after}`, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: "text/event-stream" },
      signal,
    });
    if (!response.ok || !response.body)
      throw new Error(`Sync stream failed with HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = block.match(/^event:\s*(.+)$/m)?.[1];
        const data = block.match(/^data:\s*(.+)$/m)?.[1];
        if (event === "sync" && data) {
          const parsed = JSON.parse(data) as { sequence: number; type: string };
          onEvent(parsed);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  }
}

export async function getPublicHealth(): Promise<{ ok: true; mode: "sample" | "live" }> {
  return withDeadline(async (signal) => {
    const response = await fetch(`${API_URL}/api/health`, { signal });
    return readApiPayload<{ ok: true; mode: "sample" | "live" }>(
      response,
      "Could not connect to MyMuse.",
    );
  }, 7500);
}

export async function createSession(
  accessKey?: string,
): Promise<{ token: string; feedbackScope?: string; mode: "sample" | "live" }> {
  return withDeadline(async (signal) => {
    const response = await fetch(`${API_URL}/api/session`, {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessKey: accessKey === undefined ? undefined : accessCode(accessKey),
      }),
    });
    const payload = await readApiPayload<{
      token: string;
      feedbackScope?: string;
      mode: "sample" | "live";
    }>(response, "Could not open your workspace.");
    return payload;
  }, 12000);
}
