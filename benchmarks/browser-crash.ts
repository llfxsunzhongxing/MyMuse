import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "../apps/worker/node_modules/playwright/index.mjs";
import { createBrowserManager } from "../apps/worker/src/browser.ts";

const output = process.argv[2];
assert.ok(output, "Pass a report output path");
const path = resolve(output);
await mkdir(dirname(path), { recursive: true });
const dataDir = await mkdtemp(join(dirname(path), "chrome-fault-"));
const id = randomUUID();
const target = "https://www.iana.org/help/example-domains";
let crash: (() => Promise<boolean>) | undefined;
const browser = await createBrowserManager({ dataDir }, undefined, async (profile, options) => {
  const context = await chromium.launchPersistentContext(profile, {
    ...options,
    executablePath:
      process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  });
  crash = async () => {
    const page = context.pages().find((candidate) => candidate.url() === target);
    assert.ok(page, "expected a live page");
    const cdp = await context.newCDPSession(page);
    const closed = context.waitForEvent("close", { timeout: 8000 }).then(() => true);
    const command = cdp.send("Browser.crash").catch(() => undefined);
    const result = await closed;
    await Promise.race([command, delay(1000)]);
    return result;
  };
  return context;
});
const startedAt = new Date().toISOString();
const started = performance.now();
let passed = false;
const assertions: Record<string, boolean> = {};
let error: string | undefined;
try {
  await browser.create(id, target);
  assert.match((await browser.read(id)).text, /RFC\s*2606/i);
  assertions.preCrashPageRead = true;
  assert.ok(crash && (await crash()));
  assertions.contextClosedAfterBrowserCrash = true;
  await assert.rejects(browser.read(id));
  assertions.readRejectedAfterCrash = true;
  await browser.closeSession(id);
  await browser.create(id, target);
  assert.match((await browser.read(id)).text, /RFC\s*2606/i);
  assertions.sameSessionReopenedAndRead = true;
  passed = true;
} catch (cause) {
  error = cause instanceof Error ? cause.message.split("\n")[0] : "Unknown failure";
} finally {
  await browser.close();
  await rm(dataDir, { recursive: true, force: true });
  await writeFile(
    path,
    `${JSON.stringify(
      {
        kind: "real-browser-process-crash",
        matrixId: 7,
        startedAt,
        environment: {
          os: process.platform,
          node: process.version,
          browser: "Installed Chrome via Playwright",
        },
        provider: "MyMuse Playwright Worker browser manager",
        samples: 1,
        numerator: Number(passed),
        denominator: 1,
        command: "node --import tsx benchmarks/browser-crash.ts <report.json>",
        limitations: [
          "One standalone worker session and one public read-only page.",
          "Explicit close/reopen recovery; no background task resumed.",
        ],
        target,
        assertions,
        error,
        durationMs: Math.round(performance.now() - started),
      },
      null,
      2,
    )}\n`,
  );
}
console.log(`Real Chrome crash and reopen: ${passed ? "pass" : "fail"}`);
if (!passed) process.exitCode = 1;
