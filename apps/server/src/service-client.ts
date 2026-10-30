import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

export interface InternalResponse<T> {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: T;
}

function traceparent(traceId: string) {
  // OTel trace IDs are 128-bit hex. Keep an incoming valid ID; otherwise use a
  // deterministic local span ID so audit records still carry a correlatable trace.
  const normalized = /^[a-f0-9]{32}$/i.test(traceId) ? traceId.toLowerCase() : "0".repeat(32);
  return `00-${normalized}-${"1".repeat(16)}-01`;
}

export async function internalJson<T>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    traceId: string;
    spiffeId: string;
    timeoutMs?: number;
  },
): Promise<InternalResponse<T>> {
  const url = new URL(path, baseUrl);
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const secure = url.protocol === "https:";
  const agent = secure
    ? new https.Agent({
        ca: process.env.SERVICE_CA_CERT_PATH
          ? readFileSync(process.env.SERVICE_CA_CERT_PATH)
          : undefined,
        cert: process.env.SERVICE_CLIENT_CERT_PATH
          ? readFileSync(process.env.SERVICE_CLIENT_CERT_PATH)
          : undefined,
        key: process.env.SERVICE_CLIENT_KEY_PATH
          ? readFileSync(process.env.SERVICE_CLIENT_KEY_PATH)
          : undefined,
        rejectUnauthorized: process.env.SERVICE_TLS_INSECURE !== "true",
      })
    : undefined;
  const request = secure ? https.request : http.request;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: options.method ?? (payload ? "POST" : "GET"),
        agent,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-MyMuse-Spiffe-ID": options.spiffeId,
          traceparent: traceparent(options.traceId),
          "X-Trace-Id": options.traceId,
          ...(payload ? { "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        },
        timeout: options.timeoutMs ?? 12000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let body: unknown;
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = { error: raw.slice(0, 2000) || "Empty response" };
          }
          resolve({ status: res.statusCode ?? 500, headers: res.headers, body: body as T });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Internal service timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function agentSpiffeId(agentId: string) {
  return `spiffe://mymuse.local/agent/${encodeURIComponent(agentId)}`;
}

export function runtimeSpiffeId() {
  return process.env.MYMUSE_SPIFFE_ID || "spiffe://mymuse.local/runtime/agent-core";
}
