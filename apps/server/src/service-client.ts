import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { childSignal } from "./budget.ts";

export interface InternalResponse<T> {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: T;
}

function traceparent(traceId: string) {
  const normalized = traceId.replaceAll("-", "").toLowerCase();
  const trace =
    /^[a-f0-9]{32}$/.test(normalized) && !/^0+$/.test(normalized)
      ? normalized
      : randomBytes(16).toString("hex");
  return `00-${trace}-${randomBytes(8).toString("hex")}-01`;
}

export async function internalJson<T>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    traceId: string;
    spiffeId: string;
    expectedSpiffeId?: string;
    timeoutMs?: number;
    freshConnection?: boolean;
    signal?: AbortSignal;
  },
): Promise<InternalResponse<T>> {
  const url = new URL(path, baseUrl);
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const secure = url.protocol === "https:";
  if (options.expectedSpiffeId && (!secure || process.env.SERVICE_TLS_INSECURE === "true"))
    throw new Error("SPIFFE peer verification requires verified HTTPS");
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
        ...(options.expectedSpiffeId
          ? {
              checkServerIdentity: (_hostname, cert) =>
                cert.subjectaltname === `URI:${options.expectedSpiffeId}`
                  ? undefined
                  : new Error("Unexpected SPIFFE server identity"),
            }
          : {}),
      })
    : options.freshConnection
      ? false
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
        signal: childSignal(options.timeoutMs ?? 12000, options.signal),
      },
      (res) => {
        res.once("error", reject);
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
  return process.env.MYMUSE_SPIFFE_ID || "spiffe://mymuse.local/runtime/api";
}
