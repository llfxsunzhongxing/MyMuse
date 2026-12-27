// Run the exported Expo web bundle at Android viewport sizes. Only the synthetic
// in-memory API is reachable. No USB device, registration, live OAuth or external push.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { type Browser, chromium, type Page } from "playwright";

const assets = resolve(process.argv[2] || "apps/mobile/dist/web");
assert.match(await readFile(join(assets, "index.html"), "utf8"), /_expo\/static\/js\/web/);
const folder = await mkdtemp(join(tmpdir(), "mymuse-mobile-web-"));
const captures = process.argv[3] ? resolve(process.argv[3]) : join(folder, "screens");
await mkdir(captures, { recursive: true });
process.chdir(folder);
process.env.MYMUSE_EMBEDDED_DB = "true";
process.env.MYMUSE_PUSH = "false";
const { createStore } = await import("../../server/src/db.ts");
const { createApp } = await import("../../server/src/app.ts");
const { remember } = await import("../../server/src/personal.ts");
const db = await createStore();
const publicUrl = "http://127.0.0.1:18787";
const { app, agent } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 18787,
  publicUrl,
  allowedOrigins: [],
  googleRedirectUri: publicUrl + "/api/google/callback",
  agentBackend: "sample",
  dataDir: folder,
  computerEnabled: false,
  rateLimitMax: 1200,
});
const root = new Hono();
root.get("/", serveStatic({ root: assets, path: "index.html" }));
root.get("/_expo/*", serveStatic({ root: assets }));
root.route("/", app);
const owner = "local-user";
for (const [i, [key, value]] of [
  ["取件地点", "快递放在一楼服务台，凭取件码领取。"],
  ["阅读计划", "周六上午在图书馆读完借来的书。"],
  ["取件时间", "工作日可在下午六点前取件。"],
].entries())
  await remember(db, owner, { key, value, expected: i });
const server = serve({ fetch: root.fetch, hostname: "127.0.0.1", port: 18787 });
if (!server.listening) await once(server, "listening");
let browser: Browser | undefined;
let page: Page | undefined;
const pageErrors: string[] = [];
const screenshots: string[] = [];
async function shot(label: string) {
  assert(page);
  await page.screenshot({ path: join(captures, label + ".png") });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert(overflow <= 1, "Unexpected page overflow");
  screenshots.push(label);
}
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.MYMUSE_TEST_CHROME || undefined,
  });
  const context = await browser.newContext({
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === publicUrl ? route.continue() : route.abort(),
  );
  page = await context.newPage();
  const p = page;
  p.setDefaultTimeout(12500);
  p.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 145)));
  const button = (name: string) => p.getByRole("button", { name, exact: true });
  const field = (name: string) => p.getByLabel(name, { exact: true });
  // Rehearse a USB launch while the PC is still offline, then resume.
  await p.route(publicUrl + "/api/health", (r) => r.abort("connectionfailed"), { times: 1 });
  await p.goto(publicUrl, { waitUntil: "domcontentloaded" });
  await button("重新检查连接").waitFor();
  await p.setViewportSize({ width: 740, height: 360 });
  await button("重新检查连接").scrollIntoViewIfNeeded();
  const retryPosition = await button("重新检查连接").boundingBox();
  assert(
    retryPosition && retryPosition.y >= 0 && retryPosition.y + retryPosition.height <= 361,
    "landscape reconnect is clipped",
  );
  await shot("login-landscape");
  await p.setViewportSize({ width: 360, height: 760 });
  await shot("login-360");
  await button("重新检查连接").click();
  await p.getByRole("tab", { name: "记忆", exact: true }).click();
  await field("要跟进什么？").waitFor();
  await field("查找记忆").waitFor();
  for (const [width, height] of [
    [320, 640],
    [360, 760],
    [412, 915],
    [390, 844],
  ]) {
    await p.setViewportSize({ width, height });
    await shot("memory-" + width);
  }
  await field("查找记忆").fill("取件");
  await button("查找").click();
  const choice = p.getByRole("button", { name: /取件地点.*UTC/ });
  await choice.waitFor();
  await choice.scrollIntoViewIfNeeded();
  await shot("choices-390");
  await choice.click();
  await p.getByText(/当前仅能查阅记忆[\s\S]*一楼服务台/).waitFor();
  await button("清除").first().click();
  const readUrl = publicUrl + "/api/personal/read";
  await field("查找记忆").fill("一条尚未记录的事情");
  await button("查找").click();
  await p.getByText(/没有匹配的当前记录/).waitFor();
  await field("查找记忆").fill("阅读");
  await p.route(readUrl, (r) => r.fulfill({ status: 503, json: { error: "请稍后再查" } }), {
    times: 1,
  });
  await button("查找").click();
  await button("重新查找").waitFor();
  await shot("retry-390");
  await p.route(readUrl, (r) => r.fulfill({ json: { reply: "残缺响应", choices: [null] } }), {
    times: 1,
  });
  await button("重新查找").click();
  await p.getByText(/未能核对结果/).waitFor();
  await button("重新查找").click();
  await p.getByText(/当前仅能查阅记忆[\s\S]*图书馆/).waitFor();
  await field("查找记忆").fill("旧关键词");
  let resolve!: () => void;
  const gate = new Promise<void>((r) => {
    resolve = r;
  });
  await p.route(
    readUrl,
    async (r) => {
      await gate;
      await r.fulfill({ json: { reply: "不可显示的过期答复", choices: [] } }).catch(() => {});
    },
    { times: 1 },
  );
  const first = p.waitForRequest(readUrl);
  await button("查找").click();
  await first;
  await button("取消查询").waitFor();
  await field("查找记忆").fill("取件地点");
  resolve();
  await button("查找").click();
  await p.getByText(/当前仅能查阅记忆[\s\S]*一楼服务台/).waitFor();
  assert.equal(await p.getByText("不可显示的过期答复").count(), 0);
  await button("清除").first().click();
  await field("要跟进什么？").fill("整理本周报销凭证");
  await button("查看可用时间").click();
  await button("确认安排").waitFor();
  await field("要跟进什么？").scrollIntoViewIfNeeded();
  await shot("plan-390");
  const target = publicUrl + "/api/personal/commitment";
  let sent = 0;
  p.on("request", (r) => {
    if (r.url() === target && r.postDataJSON()?.confirm) sent++;
  });
  // Keep the real server commit and drop only its reply.
  await p.route(
    target,
    async (r) => {
      const response = await r.fetch({ maxRetries: 0 });
      assert.equal(response.status(), 200);
      await r.abort("connectionfailed");
    },
    { times: 1 },
  );
  await button("确认安排").click();
  await p.getByText("已核对日程，原安排已保存", { exact: true }).waitFor();
  assert.equal(sent, 1);
  await button("重新排期").first().waitFor();
  await shot("scheduled-390");
  await button("重新排期").first().click();
  await button("确认改期").waitFor();
  await shot("reschedule-390");
  await button("确认改期").click();
  await p.getByText("已更新排期", { exact: true }).waitFor();
  assert.equal(sent, 2);
  await button("已完成").first().click();
  await button("确认完成").first().click();
  await p.getByText("近 30 天完成 1 项", { exact: true }).waitFor();
  await button("提醒与记录").click();
  await p.getByText(/✓ 整理本周报销凭证/).waitFor();
  assert.equal(
    (
      await db.query("select 1 from personal_events where owner=$1 and data->>'status'='done'", [
        owner,
      ])
    ).rows.length,
    1,
  );
  assert.equal(sent, 3);
  await shot("done-390");
  if (await button("关闭通知").count()) await button("关闭通知").click();
  // Large owners have read-only entry. Do not request a second, unbounded view.
  await p.route(publicUrl + "/api/personal/mobile", (r) =>
    r.fulfill({ json: { mode: "lookup", revision: 1000000, indexed: true, canManage: false } }),
  );
  await p.getByRole("tab", { name: "日历", exact: true }).click();
  await p.getByRole("tab", { name: "记忆", exact: true }).click();
  await p.getByText(/目前只支持查阅/).waitFor();
  assert.equal(await field("要跟进什么？").count(), 0);
  await p.setViewportSize({ width: 320, height: 640 });
  await field("查找记忆").fill("取件");
  await button("查找").click();
  await choice.waitFor();
  const reload = p.waitForResponse(publicUrl + "/api/personal/mobile");
  await p.evaluate(() => {
    window.dispatchEvent(new CustomEvent("mymuse:sync", { detail: { type: "memory.created" } }));
  });
  await reload;
  await choice.scrollIntoViewIfNeeded();
  await shot("compact-320");
  await choice.click();
  await p.getByText(/当前仅能查阅记忆[\s\S]*一楼服务台/).waitFor();
  await p.route(
    readUrl,
    (r) =>
      r.fulfill({
        json: {
          reply: "请选择需要查看的版本。",
          choices: [{ key: "超长中文记录".repeat(12), revision: 987654, day: "2026-10-20" }],
        },
      }),
    { times: 1 },
  );
  await field("查找记忆").fill("长记录");
  await button("查找").click();
  const long = p.getByRole("button", { name: /超长中文记录/ });
  await long.scrollIntoViewIfNeeded();
  const box = await long.boundingBox();
  assert(box && box.x >= 0 && box.x + box.width <= 321 && box.height >= 48);
  await shot("long-320");
  assert.deepEqual(pageErrors, []);
  console.log(JSON.stringify({ ok: true, screenshots }));
} catch (e) {
  if (page) {
    await page.screenshot({ path: join(captures, "failure.png") }).catch(() => {});
    console.error(
      "UI state",
      await page
        .locator("body")
        .innerText({ timeout: 2000 })
        .then((t) => t.slice(0, 480))
        .catch(() => "not available"),
      pageErrors,
    );
  }
  throw e;
} finally {
  await browser?.close();
  server.close();
  await agent.stop();
  await db.close();
}
