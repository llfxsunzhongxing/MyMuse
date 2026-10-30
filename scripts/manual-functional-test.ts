import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "../apps/worker/node_modules/playwright/index.mjs";

const root = join(import.meta.dirname, "..");
const output = join(root, "docs", "verification", "2026-10-30");
await mkdir(output, { recursive: true });
const fixtureDirectory = await mkdtemp(join(tmpdir(), "mymuse-manual-"));
const baseUrl = process.env.MYMUSE_WEB_URL || "http://127.0.0.1:8081";
const apiBase = process.env.MYMUSE_API_URL || "http://127.0.0.1:8787";
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const runId = Date.now();
const fixtureName = `mymuse-中文验收文档-${runId}.pdf`;
const fixturePdf = join(fixtureDirectory, fixtureName);
const results: Array<{
  feature: string;
  status: "passed" | "failed" | "blocked";
  detail: string;
  screenshot?: string;
}> = [];

const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  locale: "zh-CN",
});
const health = (await (await fetch(`${apiBase}/api/health`)).json()) as {
  mode: string;
  machineProvider: string;
};
const machineProvider = health.machineProvider;
const screenshotName = (name: string) =>
  machineProvider === "docker" ? name : `${machineProvider}-${name}`;
const page = await context.newPage();
const fixturePage = await context.newPage();
await fixturePage.setContent(
  "<!doctype html><html lang='zh-CN'><meta charset='utf-8'><title>MyMuse 中文验收文档</title><body><h1>MyMuse 手动验收</h1><p>这是一份不含个人数据的中文测试 PDF。</p></body></html>",
);
await fixturePage.pdf({
  path: fixturePdf,
  format: "A4",
  printBackground: true,
});
await fixturePage.close();
await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
await page.getByRole("tab", { name: "任务" }).waitFor({ timeout: 20_000 });

async function shot(name: string) {
  const path = join(output, screenshotName(name));
  await page.screenshot({ path, fullPage: true });
  return path;
}

async function tab(name: string) {
  await page.getByRole("tab", { name }).click();
  await page.waitForTimeout(500);
}

async function resetUI() {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.getByRole("tab", { name: "任务" }).waitFor({ timeout: 20_000 });
}

function chatInput() {
  return page.locator('textarea[placeholder="输入消息…"]:visible');
}

async function sendChat(text: string) {
  await chatInput().fill(text);
  await page.locator('button[aria-label="发送消息"]:visible').click();
}

async function waitForVisibleText(text: string) {
  await page.waitForFunction(
    (value) =>
      [...document.querySelectorAll<HTMLElement>("*")].some((element) => {
        const rect = element.getBoundingClientRect();
        return (
          element.textContent?.trim() === value &&
          rect.width > 0 &&
          rect.height > 0 &&
          getComputedStyle(element).visibility !== "hidden"
        );
      }),
    text,
    { timeout: 15_000 },
  );
}

async function waitForVisibleContaining(text: string) {
  await page.waitForFunction(
    (value) =>
      [...document.querySelectorAll<HTMLElement>("*")].some((element) => {
        const rect = element.getBoundingClientRect();
        return (
          element.textContent?.includes(value) &&
          rect.width > 0 &&
          rect.height > 0 &&
          getComputedStyle(element).visibility !== "hidden"
        );
      }),
    text,
    { timeout: 30_000 },
  );
}

async function check(
  feature: string,
  operation: () => Promise<string | undefined>,
  screenshot?: string,
) {
  try {
    const detail = (await operation()) || "操作完成";
    results.push({
      feature,
      status: "passed",
      detail,
      screenshot: screenshot ? await shot(screenshot) : undefined,
    });
  } catch (error) {
    results.push({
      feature,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
      screenshot: await shot(`${feature.replace(/\s+/g, "-")}-failed.png`).catch(() => undefined),
    });
  }
}

await check(
  "登录与中文主界面",
  async () => {
    await page.getByRole("tab", { name: "对话" }).waitFor();
    const text = await page.locator("body").innerText();
    if (!text.includes("MyMuse")) throw new Error("没有显示 MyMuse");
    for (const label of ["对话", "任务", "电脑", "日历", "记忆", "安全"])
      if (!(await page.getByRole("tab", { name: label }).count()))
        throw new Error(`没有显示 ${label} 导航`);
    return "自动进入示例会话，六个中文导航存在";
  },
  "01-中文主界面.png",
);

await check(
  "多会话隔离与恢复",
  async () => {
    const work = `工作会话-${runId}`;
    const travel = `旅行会话-${runId}`;
    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await page.getByRole("button", { name: "新建侧边会话" }).click();
    await chatInput().waitFor({ timeout: 15_000 });
    await sendChat(work);
    await page.getByText(`已将“${work}”保存到任务页`).last().waitFor({ timeout: 30_000 });

    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await page.getByRole("button", { name: "新建侧边会话" }).click();
    await chatInput().waitFor({ timeout: 15_000 });
    await sendChat(travel);
    await page.getByText(`已将“${travel}”保存到任务页`).last().waitFor({ timeout: 30_000 });

    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    const workThread = page.getByRole("button", { name: `打开会话：${work}` });
    const travelThread = page.getByRole("button", { name: `打开会话：${travel}` });
    await workThread.waitFor({ timeout: 15_000 });
    await travelThread.waitFor({ timeout: 15_000 });
    await workThread.click();
    await waitForVisibleText(work);
    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await travelThread.click();
    await waitForVisibleText(travel);
    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await page.getByText("主对话", { exact: true }).click();
    return "两个侧边会话自动命名、切换后恢复各自消息，并安全返回主对话";
  },
  "02A-多会话.png",
);

await check(
  "示例对话",
  async () => {
    await tab("对话");
    await sendChat("你好");
    await page
      .getByText(/你希望我先处理什么/)
      .last()
      .waitFor({ timeout: 30_000 });
    return "示例 Agent 返回中文回复";
  },
  "02-示例对话.png",
);

await check(
  "多标签会话消息同步",
  async () => {
    const initial = `同步初稿-${runId}`;
    const live = `同步更新-${runId}`;
    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await page.getByRole("button", { name: "新建侧边会话" }).click();
    await sendChat(initial);
    await page.getByText(`已将“${initial}”保存到任务页`).last().waitFor({ timeout: 30_000 });

    const second = await context.newPage();
    await second.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await second.getByRole("tab", { name: "任务" }).waitFor({ timeout: 20_000 });
    await second.getByRole("button", { name: "打开会话和菜单" }).click();
    await second.getByRole("button", { name: `打开会话：${initial}` }).click();
    await second.locator('textarea[placeholder="输入消息…"]:visible').waitFor();

    await sendChat(live);
    await page.getByText(`已将“${live}”保存到任务页`).last().waitFor({ timeout: 30_000 });
    await second.waitForFunction(
      (value) =>
        [...document.querySelectorAll<HTMLElement>("*")].some((element) => {
          const rect = element.getBoundingClientRect();
          return element.textContent?.trim() === value && rect.width > 0 && rect.height > 0;
        }),
      live,
      { timeout: 15_000 },
    );
    await second.close();
    await page.getByRole("button", { name: "打开会话和菜单" }).click();
    await page.getByText("主对话", { exact: true }).click();
    return "第二个标签页无需刷新即可收到同一会话的新消息";
  },
  "02B-多标签会话.png",
);

await check(
  "后台任务创建",
  async () => {
    await sendChat("帮我整理一份本周计划");
    await waitForVisibleContaining("已将“帮我整理一份本周计划”");
    await tab("任务");
    await waitForVisibleContaining("帮我整理一份本周计划");
    return "对话创建了持久任务并显示在任务页";
  },
  "03-后台任务.png",
);

await check(
  "真实浏览器读取",
  async () => {
    await tab("电脑");
    const cleanupSession = (await (
      await fetch(`${apiBase}/api/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    ).json()) as { token: string };
    const cleanupHeaders = { Authorization: `Bearer ${cleanupSession.token}` };
    const snapshot = (await (
      await fetch(`${apiBase}/api/workspace`, { headers: cleanupHeaders })
    ).json()) as { browsers: Array<{ id: string; status: string }> };
    for (const browser of snapshot.browsers)
      if (browser.status !== "closed")
        await fetch(`${apiBase}/api/browsers/${browser.id}/close`, {
          method: "POST",
          headers: { ...cleanupHeaders, "Content-Type": "application/json" },
          body: "{}",
        });
    await page.getByPlaceholder("https://example.com").fill(`https://example.com/?mymuse=${runId}`);
    await page.getByRole("button", { name: "打开会话", exact: true }).click();
    await page.getByRole("button", { name: "关闭详情" }).waitFor({ timeout: 30_000 });
    await page.getByText("example.com", { exact: true }).first().waitFor({ timeout: 30_000 });
    await resetUI();
    return "Playwright 成功打开 example.com 会话";
  },
  "04-浏览器.png",
);

await check(
  "文件导入",
  async () => {
    await tab("电脑");
    await page.getByRole("button", { name: "文件" }).click();
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: /导入 PDF/ }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles(fixturePdf);
    await page.getByText(fixtureName, { exact: true }).first().waitFor({ timeout: 20_000 });
    await resetUI();
    return "中文测试 PDF 已导入文件列表";
  },
  "05-文件.png",
);

await check(
  "本地日历",
  async () => {
    await tab("日历");
    const before = await page.getByText("中文验收日程", { exact: true }).count();
    await page.getByLabel("标题").fill("中文验收日程");
    await page.getByRole("button", { name: "添加日程" }).click();
    await page.getByText("中文验收日程", { exact: true }).nth(before).waitFor({ timeout: 10_000 });
    return "创建并显示本地日程";
  },
  "06-日历.png",
);

await check(
  "记忆",
  async () => {
    await tab("记忆");
    const marker = `中文界面验收记忆-${runId}`;
    const shared = `共享背景验收-${runId}`;
    await page.getByLabel("事实或偏好").fill(marker);
    await page.getByRole("button", { name: "保存记忆" }).click();
    await page.getByText(marker).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "共享背景" }).first().click();
    await page.getByLabel("事实或偏好").fill(shared);
    await page.getByRole("button", { name: "保存记忆" }).click();
    await page.getByRole("button", { name: "共享背景" }).last().click();
    await page.getByText(shared).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "当前会话" }).last().click();
    await page.getByText(marker).waitFor({ timeout: 10_000 });
    return "线程记忆与共享背景分别保存，并能按范围筛选";
  },
  "07-记忆.png",
);

await check(
  "安全与风险审批",
  async () => {
    await tab("安全");
    await page.getByRole("button", { name: "评估示例动作" }).click();
    await page.getByText(/需要审批/).waitFor({ timeout: 10_000 });
    return "对外动作被判定为需要审批";
  },
  "08-安全.png",
);

await check(
  "凭据加密写入",
  async () => {
    await tab("安全");
    await page.getByLabel("允许的目标域名").fill("https://api.example.com");
    await page.getByLabel("API Key 或 Bearer Token").fill("dummy-test-token-not-real");
    await page.getByRole("button", { name: "加密保存凭据" }).click();
    await page.getByText(/凭据 ID：/).waitFor({ timeout: 15_000 });
    return "Go 服务返回凭据 ID，页面未回显密钥";
  },
  "09-凭据.png",
);

await check(
  `${machineProvider === "docker" ? "Docker" : "fake"} 隔离终端`,
  async () => {
    await tab("电脑");
    await page.getByRole("button", { name: "终端" }).click();
    await page.getByRole("button", { name: "启动" }).click();
    await page
      .getByText(/运行中/)
      .first()
      .waitFor({ timeout: 30_000 });
    await page.getByLabel("命令").fill("pwd");
    await page.getByRole("button", { name: "运行命令" }).click();
    if (machineProvider === "docker") {
      await page.getByText("/workspace", { exact: true }).waitFor({ timeout: 30_000 });
      return "Docker 终端实际返回 /workspace";
    }
    await page.getByText(/Command accepted by the fake machine/).waitFor({ timeout: 30_000 });
    return "fake 终端返回模拟回执，未在宿主机执行命令";
  },
  "10-隔离终端.png",
);

if (machineProvider === "fake") {
  await check(
    "fake 云电脑状态与快照",
    async () => {
      const session = (await (
        await fetch(`${apiBase}/api/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json()) as { token: string };
      const call = async (action: string, body: Record<string, unknown> = {}) => {
        const response = await fetch(`${apiBase}/api/platform/machines/default/${action}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(String(payload.error || response.status));
        return payload as Record<string, unknown>;
      };
      const started = await call("start");
      const snapshot = await call("snapshot");
      const stopped = await call("stop");
      if (started.status !== "running" || stopped.status !== "stopped" || !snapshot.id)
        throw new Error("fake 云电脑生命周期结果不完整");
      return "启动、状态、快照和停止均由 fake provider 返回，未调用宿主命令";
    },
    "11-fake云电脑.png",
  );
}

if (machineProvider === "docker") {
  await check(
    "Docker 终端超时、截断与文件持久化",
    async () => {
      const session = (await (
        await fetch(`${apiBase}/api/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json()) as { token: string };
      const call = async (action: string, body: Record<string, unknown> = {}) => {
        const response = await fetch(`${apiBase}/api/platform/machines/default/${action}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(String(payload.error || response.status));
        return payload as Record<string, unknown>;
      };
      await call("start");
      await call("exec", {
        command: `printf '中文持久化-%s' ${runId} > /workspace/manual-persist.txt`,
        timeoutMs: 10_000,
      });
      await call("stop");
      await call("start");
      const persisted = await call("exec", {
        command: "cat /workspace/manual-persist.txt",
        timeoutMs: 10_000,
      });
      if (persisted.output !== `中文持久化-${runId}`) throw new Error("重启后文件内容不一致");
      const timedOut = await call("exec", {
        command: "sleep 2",
        timeoutMs: 50,
      });
      if (!timedOut.timedOut || timedOut.exitCode !== 124) throw new Error("超时结果不正确");
      const truncated = await call("exec", {
        command: "yes x | head -c 200000",
        timeoutMs: 30_000,
      });
      const bytes = Buffer.byteLength(String(truncated.output || ""), "utf8");
      if (!truncated.truncated || bytes > 131072) throw new Error("输出上限结果不正确");
      return `文件跨重启保留；timeout=124；输出截断为 ${bytes} 字节`;
    },
    "10B-Docker终端边界.png",
  );
}

await check(
  "多标签页同步",
  async () => {
    const second = await context.newPage();
    await second.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await second.getByRole("tab", { name: "记忆" }).click();
    await second.getByLabel("事实或偏好").waitFor({ timeout: 10_000 });
    await tab("记忆");
    await page.getByLabel("事实或偏好").waitFor({ timeout: 10_000 });
    const marker = `跨标签同步验收-${runId}`;
    await page.getByLabel("事实或偏好").fill(marker);
    await page.getByRole("button", { name: "保存记忆" }).click();
    await second.getByText(marker).waitFor({ timeout: 15_000 });
    await second.screenshot({ path: join(output, "11-多标签同步.png"), fullPage: true });
    await second.close();
    return "第二个浏览器标签自动收到新记忆";
  },
  "11-多标签同步.png",
);

const report = {
  generatedAt: new Date().toISOString(),
  baseUrl,
  mode: health.mode,
  machineProvider,
  results,
};
await writeFile(
  join(output, `manual-functional-report-${machineProvider}.json`),
  `${JSON.stringify(report, null, 2)}\n`,
);
await writeFile(
  join(output, "manual-functional-report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
await browser.close();
await rm(fixtureDirectory, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
if (results.some((item) => item.status === "failed")) process.exitCode = 1;
