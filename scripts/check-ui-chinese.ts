import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "../apps/worker/node_modules/playwright/index.mjs";

const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const allowed = new Set([
  "Agent",
  "API",
  "Bearer",
  "Cloud",
  "Docker",
  "Hypervisor",
  "ID",
  "ICS",
  "ISO",
  "iCalendar",
  "Jamie",
  "Key",
  "Linux",
  "MyMuse",
  "PDF",
  "Playwright",
  "PostgreSQL",
  "SPIFFE",
  "Token",
  "Trace",
  "URL",
  "default",
  "machine",
  "policy",
  "v1",
]);
const pages = ["对话", "任务", "电脑", "日历", "记忆", "安全"];
const root = join(import.meta.dirname, "..");
const staticFiles = [
  "apps/mobile/App.tsx",
  "apps/mobile/src/agent-ui.tsx",
  "apps/mobile/src/background-updates.tsx",
  "apps/mobile/src/browser-tool-card.tsx",
  "apps/mobile/src/chat.tsx",
  "apps/mobile/src/computer-workspace.tsx",
  "apps/mobile/src/computer.tsx",
  "apps/mobile/src/DateFields.native.tsx",
  "apps/mobile/src/DateFields.web.tsx",
  "apps/mobile/src/desktop-stream.tsx",
  "apps/mobile/src/desktop-tool-card.tsx",
  "apps/mobile/src/details.tsx",
  "apps/mobile/src/jev-tool-card.tsx",
  "apps/mobile/src/mail-tool-card.tsx",
  "apps/mobile/src/PdfReader.native.tsx",
  "apps/mobile/src/PdfReader.web.tsx",
  "apps/mobile/src/platform-ui.tsx",
  "apps/mobile/src/screens.tsx",
  "apps/mobile/src/search-tool-card.tsx",
  "apps/mobile/src/thread-artifacts.tsx",
  "apps/mobile/src/threads.tsx",
  "apps/mobile/src/ui.tsx",
];
const violations: Array<{ page: string; text: string }> = [];
const staticLabelPattern =
  /(?:accessibilityLabel|aria-label)\s*=\s*(?:"([^"]*)"|\{`([^`]*)`\}|\{"([^"]*)"\})/g;
for (const file of staticFiles) {
  const source = await readFile(join(root, file), "utf8");
  for (const match of source.matchAll(staticLabelPattern)) {
    const label = (match[1] || match[2] || match[3] || "").replace(/\$\{[^}]+\}/g, " ");
    const withoutAllowed = label
      .replace(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/gi, " ")
      .replace(new RegExp(`\\b(${[...allowed].join("|")})\\b`, "g"), " ");
    if (/[A-Za-z]{3,}/.test(withoutAllowed))
      violations.push({ page: `源码：${file}`, text: label.trim().slice(0, 300) });
  }
}

const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
await page.goto(process.env.MYMUSE_WEB_URL || "http://127.0.0.1:8081", {
  waitUntil: "domcontentloaded",
});
try {
  await page.getByRole("tab", { name: "任务" }).waitFor({ timeout: 5_000 });
} catch {
  const env = await readFile(join(root, ".env"), "utf8").catch(() => "");
  const accessKey = [...env.matchAll(/^MYMUSE_ACCESS_KEY=(.*)$/gm)].at(-1)?.[1]?.trim();
  if (!accessKey) throw new Error("实时工作区需要本地 MYMUSE_ACCESS_KEY");
  await page.getByLabel("工作区访问码").fill(accessKey);
  await page.getByRole("button", { name: "打开工作区" }).click();
  await page.getByRole("tab", { name: "任务" }).waitFor({ timeout: 20_000 });
}

async function scan(name: string) {
  await page.waitForTimeout(500);
  const controls = await page
    .locator("button:visible, [role='button']:visible, [role='tab']:visible")
    .evaluateAll((nodes) =>
      nodes
        .filter(
          (node) =>
            !["打开任务：", "打开会话：", "查看动作：", "打开 PDF：", "浏览器预览：", "打开 "].some(
              (prefix) => node.getAttribute("aria-label")?.startsWith(prefix),
            ),
        )
        .map((node) => node.textContent?.trim() || ""),
    );
  const placeholders = await page
    .locator("[placeholder]:visible")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("placeholder") || ""));
  const labels = await page.locator("[aria-label]").evaluateAll((nodes) =>
    nodes
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          !node.closest("[data-mymuse-external-content='true']") &&
          !node.closest(
            "[aria-label^='打开任务：'], [aria-label^='打开会话：'], [aria-label^='查看动作：']",
          )
        );
      })
      .map((node) => node.getAttribute("aria-label") || ""),
  );
  for (const line of [...controls, ...placeholders, ...labels].join("\n").split(/\n+/)) {
    const withoutAllowed = line
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/[\w.\-\u3400-\u9fff]+\.(?:pdf|txt|ics)\b/gi, " ")
      .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, " ")
      .replace(/\b[a-f0-9]{16,}\b/gi, " ")
      .replace(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/gi, " ")
      .replace(new RegExp(`\\b(${[...allowed].join("|")})\\b`, "g"), " ");
    if (/[A-Za-z]{3,}/.test(withoutAllowed))
      violations.push({ page: name, text: line.trim().slice(0, 300) });
  }
}

async function closeSheet() {
  const close = page.getByRole("button", { name: "关闭详情" });
  if (await close.count()) await close.first().click();
}

for (const name of pages) {
  await page.getByRole("tab", { name }).click();
  await scan(name);
}

await page.getByRole("tab", { name: "对话" }).click();
await page.getByRole("button", { name: "打开会话和菜单" }).click();
await scan("会话菜单");
await closeSheet();

const notifications = page.getByRole("button", { name: /^通知，/ });
if (await notifications.count()) {
  await notifications.first().click();
  await scan("通知");
  await closeSheet();
}

await page.getByRole("tab", { name: "任务" }).click();
const task = page.locator("[aria-label^='打开任务：']").first();
if (await task.count()) {
  await task.click();
  await page.getByRole("button", { name: "关闭详情" }).waitFor({ timeout: 10_000 });
  await scan("任务详情");
  await closeSheet();
}

await page.getByRole("tab", { name: "电脑" }).click();
const browserSession = page.getByText(/example\.com\/\?mymuse=/).first();
if (await browserSession.count()) {
  await browserSession.click();
  await page.getByRole("button", { name: "关闭详情" }).waitFor({ timeout: 10_000 });
  await scan("浏览器详情");
  await closeSheet();
}
await page.getByRole("button", { name: "文件" }).click();
const file = page.getByText(/mymuse-中文验收文档-/).first();
if (await file.count()) {
  await file.click();
  await page.getByRole("button", { name: "关闭详情" }).waitFor({ timeout: 10_000 });
  await scan("文件详情");
  await closeSheet();
}

await browser.close();
const unique = [...new Map(violations.map((item) => [`${item.page}:${item.text}`, item])).values()];
if (unique.length) {
  console.error(JSON.stringify(unique, null, 2));
  process.exitCode = 1;
} else {
  console.log("六页与菜单、通知、任务、浏览器、文件详情未发现未登记英文词。");
}
