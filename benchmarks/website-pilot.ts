import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { EventSchemas, EventType } from "@ag-ui/core";
import { lastValueFrom, timeout, toArray } from "rxjs";
import { chromium } from "../apps/worker/node_modules/playwright/index.mjs";
import { createBrowserManager } from "../apps/worker/src/browser.ts";
import { createWorkerServer } from "../apps/worker/src/server.ts";

const smokeTasks = [
  {
    id: "iana-domains",
    url: "https://www.iana.org/help/example-domains",
    question: "这份说明引用了哪一份 RFC 来解释示例域名？请给出编号。",
    answer: /RFC\s*2606/i,
  },
  {
    id: "sqlite-about",
    url: "https://www.sqlite.org/about.html",
    question: "SQLite 的源代码以什么版权状态发布？",
    answer: /public domain|公有领域|公共领域/i,
  },
  {
    id: "python-venv",
    url: "https://docs.python.org/3.13/library/venv.html",
    question: "venv 在目标目录中创建的配置文件叫什么？",
    answer: /\bpyvenv\.cfg\b/i,
  },
  {
    id: "mdn-418",
    url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/418",
    question: "HTTP 418 的英文状态名称是什么？保留英文原称。",
    answer: /I['’]m a teapot/i,
  },
];

const additionalTasks = [
  {
    id: "mdn-429",
    url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429",
    question: "服务端可通过哪个响应头告知客户端等待后再试？请写英文头名。",
    answer: /Retry-After/i,
  },
  {
    id: "git-status",
    url: "https://git-scm.com/docs/git-status",
    question: "请给出显示简短状态输出的长选项。",
    answer: /--short\b/i,
  },
  {
    id: "go-maps",
    url: "https://pkg.go.dev/maps#Clone",
    question: "maps.Clone 是深拷贝还是浅拷贝？",
    answer: /shallow (?:copy|clone)|浅拷贝|浅复制/i,
  },
  {
    id: "rust-replace",
    url: "https://doc.rust-lang.org/std/mem/fn.replace.html",
    question: "mem::replace 返回新写入的值，还是目标位置的旧值？",
    answer: /(?:old|previous)\s+(?:(?:dest|dst)\s+)?value|原值|旧值/i,
  },
  {
    id: "sqlite-wal",
    url: "https://www.sqlite.org/wal.html",
    question: "启用 SQLite WAL 模式时，文档给出的 PRAGMA 语句是什么？",
    answer: /PRAGMA\s+journal_mode\s*=\s*WAL/i,
  },
  {
    id: "git-fetch",
    url: "https://git-scm.com/docs/git-fetch",
    question: "git fetch 中删除远程已不存在的跟踪引用所用的长选项是什么？",
    answer: /--prune\b/i,
  },
  {
    id: "mdn-204",
    url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/204",
    question: "HTTP 204 的英文状态名称是什么？保留英文原称。",
    answer: /No Content/i,
  },
  {
    id: "python-zipfile",
    url: "https://docs.python.org/3.13/library/zipfile.html",
    question: "zipfile 中用于解压所有成员的 ZipFile 方法叫什么？",
    answer: /\bextractall\b/i,
  },
];
const mode = process.argv[3];
const reviewIds = new Set(["go-maps", "rust-replace", "sqlite-wal"]);
const tasks =
  mode === "--extended"
    ? [...smokeTasks, ...additionalTasks]
    : mode === "--review"
      ? additionalTasks.filter((task) => reviewIds.has(task.id))
      : smokeTasks;

function normalizeEvidence(text: string) {
  return text.replace(/[\u200b\ufeff]/g, "").replaceAll(String.fromCharCode(96), "");
}

const output = process.argv[2];
const databaseUrl = process.env.MYMUSE_LIVE_DATABASE_URL;
assert.ok(output && databaseUrl, "Report path and isolated MYMUSE_LIVE_DATABASE_URL are required");
process.env.WORKSPACE_MODE = "live";
process.env.AGENT_BACKEND = "model";
process.env.MODEL = "openai/deepseek-chat";
process.env.WEB_SEARCH_ENABLED = "false";
process.env.COMPUTER_ENABLED = "false";
process.env.JEV_MODE = "off";
process.env.TASK_WORKER_ENABLED = "false";
process.env.MYMUSE_ACCESS_KEY = randomBytes(24).toString("hex");
process.env.MYMUSE_ENCRYPTION_KEY = randomBytes(32).toString("base64");
for (const name of [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "INFRA_SERVICE_URL",
  "AGENT_CORE_URL",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
])
  process.env[name] = "";
const reportPath = resolve(output);
await mkdir(dirname(reportPath), { recursive: true });
const dataDir = await mkdtemp(join(dirname(reportPath), "website-"));
const token = randomBytes(24).toString("hex");
const worker = await createWorkerServer(
  { token, dataDir: join(dataDir, "profiles"), maxSessions: tasks.length },
  (options) =>
    createBrowserManager(options, undefined, (profile, launch) =>
      chromium.launchPersistentContext(profile, {
        ...launch,
        executablePath:
          process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      }),
    ),
);
await new Promise<void>((ready, reject) => {
  worker.server.once("error", reject);
  worker.server.listen(0, "127.0.0.1", ready);
});
const port = (worker.server.address() as AddressInfo).port;
process.env.BROWSER_WORKER_URL = `http://127.0.0.1:${port}`;
process.env.WORKER_TOKEN = token;
process.env.DATABASE_URL = databaseUrl;
process.env.DATA_DIR = dataDir;

const { readConfig } = await import("../apps/server/src/config.ts");
const { createApp } = await import("../apps/server/src/app.ts");
const { createStore } = await import("../apps/server/src/db.ts");
const { ConversationAgent } = await import("../apps/server/src/engine/conversation.ts");
const results: Array<Record<string, unknown>> = [];
const startedAt = new Date().toISOString();
const config = readConfig();
try {
  assert.ok(process.env.OPENAI_API_KEY, "DeepSeek API key missing");
  const db = await createStore({ dataDir, databaseUrl });
  try {
    const { agent } = await createApp(db, config);
    try {
      for (const task of tasks) {
        const started = performance.now();
        const sessions = new Set<string>();
        try {
          const run = new ConversationAgent(config, agent, `website-pilot-${randomUUID()}`);
          const content =
            "请实际打开这个公开页面 " +
            task.url +
            "，仅根据页面回答：" +
            task.question +
            " 附上浏览得到的来源 URL。只读取页面，不登录、不提交、不修改网页。";
          const events = (
            await lastValueFrom(
              run
                .run({
                  threadId: randomUUID(),
                  runId: randomUUID(),
                  messages: [{ id: randomUUID(), role: "user", content }],
                  tools: [],
                  context: [],
                  state: {},
                })
                .pipe(timeout({ each: 30_000 }), toArray()),
            )
          ).map((event) => EventSchemas.parse(event));
          const calls = new Set(
            events.flatMap((event) =>
              event.type === EventType.TOOL_CALL_START && event.toolCallName === "browse_web"
                ? [event.toolCallId]
                : [],
            ),
          );
          const observations: Array<{ url?: string; evidence?: string; error?: string }> = [];
          for (const event of events) {
            if (event.type !== EventType.TOOL_CALL_RESULT || !calls.has(event.toolCallId)) continue;
            try {
              const page = JSON.parse(event.content);
              if (typeof page.sessionId === "string" && /^[a-f\d-]{36}$/i.test(page.sessionId))
                sessions.add(page.sessionId);
              const nodes = Array.isArray(page.nodes) ? page.nodes : [];
              const source = [page.text, page.aria, ...nodes.map((node) => node?.name)]
                .filter((value): value is string => typeof value === "string")
                .join("\n");
              observations.push({
                url: typeof page.url === "string" ? page.url : undefined,
                evidence: normalizeEvidence(source).match(task.answer)?.[0],
                error: typeof page.error === "string" ? page.error.slice(0, 180) : undefined,
              });
            } catch {
              observations.push({ error: "Invalid browser tool event" });
            }
          }
          const lastTool = events.findLastIndex(
            (event) => event.type === EventType.TOOL_CALL_RESULT,
          );
          const reply = events
            .slice(lastTool + 1)
            .flatMap((event) =>
              event.type === EventType.TEXT_MESSAGE_CONTENT ||
              event.type === EventType.TEXT_MESSAGE_CHUNK
                ? [event.delta ?? ""]
                : [],
            )
            .join("");
          const completed =
            events.some((event) => event.type === EventType.RUN_FINISHED) &&
            !events.some((event) => event.type === EventType.RUN_ERROR);
          const pass =
            completed &&
            task.answer.test(normalizeEvidence(reply)) &&
            observations.some(
              (item) => item.url === task.url && item.evidence && reply.includes(item.url),
            );
          results.push({
            id: task.id,
            url: task.url,
            pass,
            completed,
            browserCalls: calls.size,
            observations,
            reply: reply.slice(0, 500),
            durationMs: Math.round(performance.now() - started),
          });
        } catch (error) {
          results.push({
            id: task.id,
            url: task.url,
            pass: false,
            error: error instanceof Error ? error.name : "Run failure",
            durationMs: Math.round(performance.now() - started),
          });
        }
        await Promise.allSettled(
          [...sessions].map((id) =>
            fetch(`http://127.0.0.1:${port}/sessions/${id}/close`, {
              method: "POST",
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(10_000),
            }),
          ),
        );
        console.log(`${task.id}: ${results.at(-1)?.pass ? "pass" : "fail"}`);
      }
    } finally {
      await agent.stop();
    }
  } finally {
    await db.close();
  }
} finally {
  await worker.close();
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        kind: "public-website-model-pilot",
        environment: {
          node: process.version,
          os: process.platform,
          worker: "Playwright with installed Chrome",
          model: config.model,
          database: "isolated PostgreSQL",
        },
        startedAt,
        provider: "DeepSeek + public websites via MyMuse browser",
        samples: tasks.length,
        numerator: results.filter((result) => result.pass).length,
        denominator: tasks.length,
        command:
          "node --import tsx benchmarks/website-pilot.ts <report.json>" +
          (mode === "--extended" || mode === "--review" ? ` ${mode}` : ""),
        acceptance:
          "Completed model run; real browser result at the declared URL contains expected evidence; final answer matches and cites that result.",
        limitations: [
          "Fixed read-only tasks; one attempt each with no operator assistance.",
          "Single-page questions with supplied URLs; no estimate of general autonomous website task success.",
        ],
        results,
      },
      null,
      2,
    )}\n`,
  );
}
if (results.some((result) => !result.pass)) process.exitCode = 1;
