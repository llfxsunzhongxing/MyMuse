import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { compactBrowserObservation } from "../../server/src/browser.ts";

const executablePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage();
const sections = Array.from(
  { length: 180 },
  (_, index) => `
  <section aria-labelledby="s${index}">
    <h2 id="s${index}">Section ${index}</h2>
    <p>${"Long page content and evidence. ".repeat(12)}</p>
    <button data-index="${index}">Open section ${index}</button>
    <a href="https://example.com/${index}">Reference ${index}</a>
  </section>
`,
);
await page.setContent(
  `<main>${sections.join("")}<canvas width="300" height="120"></canvas></main>`,
);
const structured = await page.evaluate(() => {
  const text = document.body?.innerText ?? "";
  const controls = Array.from(
    document.querySelectorAll("a[href],button,input,textarea,select,[role]"),
  );
  return {
    textCharacters: text.length,
    controls: controls.length,
    text: text,
    nodes: controls.slice(0, 300).map((element, index) => ({
      ref: `m${index + 1}`,
      role: element.getAttribute("role") || element.tagName.toLowerCase(),
      name: (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 80),
      disabled: false,
      x: 0,
      y: 0,
    })),
  };
});
const aria = await page.locator("body").ariaSnapshot();
const estimate = (value: string) => Math.ceil(value.length / 4);
const compact = compactBrowserObservation(
  {
    url: "benchmark://long-page",
    title: "Long page",
    text: structured.text,
    truncated: false,
    aria,
    nodes: structured.nodes,
    semantic: true,
    pageContext: "aria",
    untrusted: true,
  },
  450,
);
const structuredText = JSON.stringify(compact);
const report = {
  kind: "page-context",
  host: process.platform,
  rawTextCharacters: structured.textCharacters,
  rawTextEstimatedTokens: estimate(structured.text),
  ariaCharacters: aria.length,
  ariaEstimatedTokens: estimate(aria),
  structuredEstimatedTokens: estimate(structuredText),
  budgetedEstimatedTokens: compact.contextEstimatedTokens,
  contextTruncated: compact.contextTruncated ?? false,
  controls: structured.controls,
  returnedControls: structured.nodes.length,
  tokenizer: "character/4 approximation",
};
const output = join(import.meta.dirname, "..", "..", "..", ".data", "benchmarks");
await mkdir(output, { recursive: true });
await writeFile(join(output, "page-context.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
