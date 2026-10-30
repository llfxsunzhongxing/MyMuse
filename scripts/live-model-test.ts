import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "../apps/worker/node_modules/playwright/index.mjs";

type Message = {
  role?: string;
  content?: unknown;
};

const root = join(import.meta.dirname, "..");
const apiBase = process.env.MYMUSE_API_URL || "http://127.0.0.1:8787";
const webUrl = process.env.MYMUSE_WEB_URL || "http://127.0.0.1:8081";
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const outputDir = join(root, "docs", "verification", "2026-10-30");
const reportPath = join(outputDir, "live-model-report.json");
const screenshotPath = join(outputDir, "12-live-DeepSeek.png");

async function envValue(name: string) {
  try {
    const source = await readFile(join(root, ".env"), "utf8");
    return [...source.matchAll(new RegExp(`^${name}=(.*)$`, "gm"))].at(-1)?.[1]?.trim() ?? "";
  } catch {
    return "";
  }
}

async function writeReport(value: Record<string, unknown>) {
  await writeFile(reportPath, `${JSON.stringify(value, null, 2)}\n`);
}

const health = (await (await fetch(`${apiBase}/api/health`)).json()) as {
  mode?: string;
  agentConfigured?: boolean;
};
const accessKey = await envValue("MYMUSE_ACCESS_KEY");
if (health.mode !== "live" || !health.agentConfigured || !accessKey) {
  await writeReport({
    generatedAt: new Date().toISOString(),
    status: "blocked",
    reason:
      health.mode !== "live"
        ? "API 当前不是 live 模式"
        : !health.agentConfigured
          ? "实时模型尚未配置"
          : "未读取到本地工作区访问码",
  });
  console.log(JSON.stringify({ status: "blocked", report: reportPath }));
  process.exit(0);
}

const browser = await chromium.launch({ executablePath: chromePath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  await page.goto(webUrl, { waitUntil: "domcontentloaded" });
  const sessionResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/session") &&
      response.request().method() === "POST" &&
      response.ok(),
  );
  await page.getByLabel("工作区访问码").waitFor({ timeout: 15_000 });
  await page.getByLabel("工作区访问码").fill(accessKey);
  await page.getByRole("button", { name: "打开工作区" }).click();
  const session = await sessionResponse;
  if (!session.ok()) throw new Error(`访问码登录失败：HTTP ${session.status}`);
  const token = (await session.json()).token as string;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  await page.getByRole("tab", { name: "任务" }).waitFor({ timeout: 30_000 });

  const pageResponse = await fetch(`${apiBase}/api/chat/threads?archived=false`, { headers });
  if (!pageResponse.ok) throw new Error(`会话列表读取失败：HTTP ${pageResponse.status}`);
  const pageData = (await pageResponse.json()) as { main: { id: string } };
  const prompt = `请只回复一句简体中文：MyMuse 实时模型验收成功。请求编号 ${Date.now()}`;
  const input = page.locator('textarea[placeholder="输入消息…"]:visible');
  await input.fill(prompt);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  const startedAt = Date.now();
  let reply = "";
  while (Date.now() - startedAt < 120_000) {
    const response = await fetch(`${apiBase}/api/chat/threads/${pageData.main.id}/messages`, {
      headers,
    });
    if (response.ok) {
      const snapshot = (await response.json()) as { messages: Message[] };
      const promptIndex = snapshot.messages.findIndex(
        (message) => message.role === "user" && message.content === prompt,
      );
      if (promptIndex >= 0) {
        reply =
          snapshot.messages
            .slice(promptIndex + 1)
            .filter(
              (message): message is Message & { content: string } =>
                message.role === "assistant" && typeof message.content === "string",
            )
            .map((message) => message.content)
            .join("\n")
            .trim() || "";
        if (reply) break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!reply) throw new Error("120 秒内没有收到保存后的实时模型回复");
  if (!/[\u3400-\u9fff]/.test(reply)) throw new Error("实时模型回复不是简体中文");
  await page.screenshot({ path: screenshotPath, fullPage: true });
  const report = {
    generatedAt: new Date().toISOString(),
    status: "passed",
    mode: health.mode,
    latencyMs: Date.now() - startedAt,
    prompt,
    replyPreview: reply.slice(0, 500),
    screenshot: screenshotPath,
  };
  await writeReport(report);
  console.log(
    JSON.stringify({ status: "passed", latencyMs: report.latencyMs, report: reportPath }),
  );
} catch (error) {
  const report = {
    generatedAt: new Date().toISOString(),
    status: "failed",
    error: error instanceof Error ? error.message : String(error),
    screenshot: screenshotPath,
  };
  await writeReport(report).catch(() => {});
  console.error(JSON.stringify({ status: "failed", error: report.error }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
