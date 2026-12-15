import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { type BrowserModelContext, compactBrowserObservation } from "../../server/src/browser.ts";
import { createBrowserManager } from "../src/browser.ts";
import { type html, origin, startFixtureProxy } from "./browser-fixtures.ts";

type Browser = Awaited<ReturnType<typeof createBrowserManager>>;
type Replay = {
  id: string;
  path: keyof typeof html | "/manual.pdf";
  longPage?: true;
  run: (task: {
    browser: Browser;
    id: string;
    observe: (query?: string) => Promise<BrowserModelContext>;
  }) => Promise<void>;
};

function reference(observation: BrowserModelContext, name: string) {
  const control = observation.nodes?.find((node) => node.name === name && !node.disabled);
  assert(control, `Control missing from model context: ${name}`);
  return control.ref;
}
function assertPng(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert(bytes.length > 100);
}

const tasks: Replay[] = [
  {
    id: "archive-late-control",
    path: "/archive",
    longPage: true,
    async run({ browser, id, observe }) {
      assert(!(await observe()).nodes?.some((node) => node.name === "Archive Falcon"));
      const ref = reference(await observe("Archive Falcon"), "Archive Falcon");
      await browser.input(id, { type: "click", ref });
      assert.match((await browser.read(id)).text, /^Falcon archived/);
    },
  },
  {
    id: "form-fill-select-check-submit",
    path: "/form",
    longPage: true,
    async run({ browser, id, observe }) {
      const field = reference(await observe("Request reference"), "Request reference");
      await browser.input(id, { type: "fill", ref: field, text: "PR-974" });
      const tier = reference(await observe("Request tier"), "Request tier");
      await browser.input(id, { type: "select", ref: tier, option: "priority" });
      const accepted = reference(await observe("Request accepted"), "Request accepted");
      await browser.input(id, { type: "check", ref: accepted });
      const submit = reference(await observe("Send request fixture"), "Send request fixture");
      await browser.input(id, { type: "click", ref: submit });
      assert.match((await browser.read(id)).text, /^Received: PR-974 \/ priority \/ true/);
    },
  },
  {
    id: "recover-late-evidence",
    path: "/details",
    longPage: true,
    async run({ observe }) {
      const observation = await observe("Emergency rotation");
      assert.match(
        observation.text,
        /^Emergency rotation begins at 21:15 local time on Wednesday\./,
      );
    },
  },
  {
    id: "aria-labelledby-navigation",
    path: "/shipping",
    longPage: true,
    async run({ browser, id, observe }) {
      const ref = reference(await observe("Quartz shipment"), "Open Quartz shipment");
      await browser.input(id, { type: "click", ref });
      const result = await browser.read(id);
      assert.equal(result.url, `${origin}/receipt`);
      assert.equal(result.text, "Quartz shipment received at Dock 7.");
    },
  },
  {
    id: "stable-reference-after-reorder",
    path: "/reorder",
    longPage: true,
    async run({ browser, id, observe }) {
      const initial = await observe();
      const keep = reference(initial, "Keep existing record");
      await browser.input(id, { type: "click", ref: reference(initial, "Reorder controls") });
      assert.equal(reference(await observe(), "Keep existing record"), keep);
      await browser.input(id, { type: "click", ref: keep });
      assert.match((await browser.read(id)).text, /^Existing record retained/);
      await browser.navigate(id, `${origin}/archive`);
      await observe("Archive Falcon");
      await assert.rejects(browser.input(id, { type: "click", ref: keep }), {
        code: "STALE_REFERENCE",
      });
    },
  },
  {
    id: "persist-browser-state-across-reopen",
    path: "/inventory",
    longPage: true,
    async run({ browser, id, observe }) {
      const ref = reference(await observe("Save Acorn"), "Save Acorn");
      await browser.input(id, { type: "click", ref });
      assert.match((await browser.read(id)).text, /^Item Acorn saved/);
      await browser.closeSession(id);
      await browser.create(id, `${origin}/inventory`);
      assert.match((await browser.read(id)).text, /^Item Acorn saved/);
    },
  },
  {
    id: "canvas-screenshot-and-input",
    path: "/canvas",
    async run({ browser, id, observe }) {
      assert.equal((await observe()).pageContext, "screenshot");
      const before = await browser.screenshot(id);
      assertPng(before);
      await browser.input(id, { type: "click", x: 130, y: 80 });
      assert.match((await browser.read(id)).text, /Canvas activated/);
      const after = await browser.screenshot(id);
      assertPng(after);
      assert(!before.equals(after));
    },
  },
  {
    id: "pdf-screenshot-fallback",
    path: "/manual.pdf",
    async run({ browser, id, observe }) {
      const result = await observe();
      assert.equal(result.url, `${origin}/manual.pdf`);
      assert.equal(result.pageContext, "screenshot");
      assertPng(await browser.screenshot(id));
    },
  },
];

async function verifyNegativeCases(browser: Browser) {
  const cases = [];
  const id = randomUUID();
  async function check(name: string, run: () => Promise<void>) {
    const start = performance.now();
    try {
      await run();
      cases.push({ name, passed: true, elapsedMs: Math.round(performance.now() - start) });
    } catch (cause) {
      cases.push({
        name,
        passed: false,
        elapsedMs: Math.round(performance.now() - start),
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  try {
    await browser.create(id, `${origin}/reorder`);
    const keep = reference(
      compactBrowserObservation(await browser.read(id)),
      "Keep existing record",
    );
    await check("dom-reorder-does-not-activate-wrong-control", async () => {
      const move = reference(compactBrowserObservation(await browser.read(id)), "Reorder controls");
      await browser.input(id, { type: "click", ref: move });
      assert.equal(
        reference(compactBrowserObservation(await browser.read(id)), "Keep existing record"),
        keep,
      );
      await browser.input(id, { type: "click", ref: keep });
      const text = (await browser.read(id)).text;
      assert.match(text, /^Existing record retained/);
      assert.doesNotMatch(text, /Wrong control/);
    });
    await check("stale-reference-after-navigation", async () => {
      await browser.navigate(id, `${origin}/canvas`);
      await browser.read(id);
      await assert.rejects(browser.input(id, { type: "click", ref: keep }), {
        code: "STALE_REFERENCE",
      });
      assert.match((await browser.read(id)).text, /Canvas inactive/);
    });
    await check("canvas-without-semantic-targets", async () => {
      const page = await browser.read(id);
      assert.equal(page.pageContext, "screenshot");
      assert.ok(!page.nodes?.some((node) => node.role === "button"));
      assertPng(await browser.screenshot(id));
      assert.match(page.text, /Canvas inactive/);
    });
    await check("navigation-timeout-is-error", async () => {
      await assert.rejects(browser.navigate(id, `${origin}/fixture-timeout`), {
        code: "NAVIGATION_FAILED",
      });
    });
  } finally {
    if (browser.list().some((session) => session.id === id)) await browser.closeSession(id);
  }
  return cases;
}

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function tokenCounts(strings: string[]) {
  const prefix = process.env.MYMUSE_BENCH_TOKENIZER_PREFIX;
  if (!prefix)
    return {
      tokenizer: "character/4 approximation",
      counts: strings.map((text) => Math.ceil(text.length / 4)),
    };
  const require = createRequire(join(prefix, "package.json"));
  const { getEncoding } = require("js-tiktoken") as {
    getEncoding: (name: "cl100k_base") => {
      encode: (text: string, allow: [], reject: []) => number[];
    };
  };
  const version = "1.0.21";
  const { dependencies } = require(join(prefix, "package.json")) as {
    dependencies?: Record<string, string>;
  };
  if (dependencies?.["js-tiktoken"] !== version)
    throw new Error(`Install the benchmark tokenizer with --save-exact js-tiktoken@${version}`);
  const encoding = getEncoding("cl100k_base");
  return {
    tokenizer: `cl100k_base (js-tiktoken ${version})`,
    counts: strings.map((text) => encoding.encode(text, [], []).length),
  };
}

const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const executablePath =
  process.env.CHROME_PATH ||
  (process.platform === "win32" && existsSync(chrome) ? chrome : undefined);
// Recent Chrome attempts HTTPS on HTTP input. Serve this single fixture origin
// over plaintext on an isolated proxy that cannot connect to other machines.
const fixtureArg = `--unsafely-treat-insecure-origin-as-secure=${origin}`;
const output =
  process.env.MYMUSE_BENCH_OUTPUT ?? join(import.meta.dirname, "../../../.data/benchmarks");
const budget = 450;
await mkdir(output, { recursive: true });
const profiles = await mkdtemp(join(output, "browser-replay-"));
const fixture = await startFixtureProxy();
let worker: Browser | undefined;
try {
  worker = await createBrowserManager(
    { dataDir: profiles },
    async () => fixture,
    (directory, options) =>
      chromium.launchPersistentContext(directory, {
        ...options,
        executablePath,
        args: [...(options?.args ?? []), fixtureArg],
      }),
  );
  const browser = worker;
  const baseline = await chromium.launch({
    executablePath,
    headless: true,
    proxy: { server: fixture.url },
    args: [fixtureArg],
  });
  const baselineTexts = new Map<string, string>();
  const browserVersion = baseline.version();
  try {
    const page = await baseline.newPage();
    for (const task of tasks) {
      if (!task.longPage) continue;
      await page.goto(`${origin}${task.path}`, { waitUntil: "domcontentloaded" });
      baselineTexts.set(task.id, await page.locator("body").innerText());
    }
  } finally {
    await baseline.close();
  }

  const results = [];
  const corpus: string[] = [];
  for (const task of tasks) {
    const id = randomUUID();
    const startedAt = performance.now();
    const reads: string[] = [];
    const observe = async (query?: string) => {
      const compact = compactBrowserObservation(
        { sessionId: id, ...(await browser.read(id, query)) },
        budget,
      );
      reads.push(JSON.stringify(compact));
      return compact;
    };
    let error: string | undefined;
    try {
      const requestsBefore = fixture.requests.length;
      await browser.create(id, `${origin}${task.path}`);
      assert(fixture.requests.slice(requestsBefore).includes(task.path));
      await task.run({ browser, id, observe });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (browser.list().some((session) => session.id === id)) await browser.closeSession(id);
    }
    const baselineIndex = corpus.push(baselineTexts.get(task.id) ?? "") - 1;
    const readIndex = corpus.length;
    corpus.push(...reads);
    results.push({
      id: task.id,
      fixture: task.path,
      longPage: task.longPage ?? false,
      passed: error === undefined,
      ...(error ? { error } : {}),
      elapsedMs: Math.round(performance.now() - startedAt),
      baselineIndex,
      readIndex,
      reads: reads.length,
    });
  }
  const { tokenizer, counts } = tokenCounts(corpus);
  const observations = results.map(({ baselineIndex, readIndex, reads, ...result }) => ({
    ...result,
    ...(result.longPage ? { rawBodyTokens: counts[baselineIndex] } : {}),
    modelContextTokens: counts.slice(readIndex, readIndex + reads),
  }));
  const longPages = observations.filter((item) => item.longPage);
  const successes = observations.filter((item) => item.passed).length;
  const negativeObservations = await verifyNegativeCases(browser);
  const report = {
    kind: "browser-fixture-replay",
    provider: "playwright-chromium-browser-manager",
    host: `${process.platform} ${release()}`,
    recordedAt: new Date().toISOString(),
    browserVersion,
    corpusSha256: fixture.corpusSha256,
    model: null,
    tokenizer,
    estimatedContextBudget: budget,
    samples: observations.length,
    successes,
    successRate: successes / observations.length,
    longPageSamples: longPages.length,
    longPageSuccessRate: longPages.filter((item) => item.passed).length / longPages.length,
    medianRawBodyTokens: median(longPages.map((item) => item.rawBodyTokens ?? 0)),
    medianLongPageModelContextTokens: median(longPages.flatMap((item) => item.modelContextTokens)),
    observations,
    negativeObservations,
    modelAutonomousSuccessRate: null,
  };
  const serialized = JSON.stringify(report, null, 2);
  await writeFile(join(output, "page-context.json"), `${serialized}\n`);
  console.log(serialized);
  if (successes !== observations.length || negativeObservations.some((item) => !item.passed))
    process.exitCode = 1;
} finally {
  if (worker) await worker.close();
  else await fixture.close();
  await rm(profiles, { recursive: true, force: true, maxRetries: 3 });
}
