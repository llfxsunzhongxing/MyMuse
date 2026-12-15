import { randomBytes } from "node:crypto";
import type { JSHandle, Page } from "playwright";
import { WorkerError } from "./errors.ts";

interface ReferenceState {
  prefix: string;
  next: number;
  refs: WeakMap<Element, string>;
  visible: Map<string, Element>;
}

export class BrowserObservation {
  private readonly page: Page;
  private references?: Promise<JSHandle<ReferenceState>>;

  constructor(page: Page) {
    this.page = page;
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      const previous = this.references;
      this.references = undefined;
      void previous?.then((handle) => handle.dispose()).catch(() => {});
    });
  }

  async read(query = "") {
    const terms =
      query
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu)
        ?.slice(0, 12) ?? [];
    this.references ??= this.page.evaluateHandle(
      (prefix) => ({
        prefix,
        next: 0,
        refs: new WeakMap<Element, string>(),
        visible: new Map<string, Element>(),
      }),
      (randomBytes(6).readUIntBE(0, 6) + 100_000_000_000_000).toString(),
    );
    const result = await (await this.references).evaluate((state, searchTerms) => {
      const helpers = {
        roleFor(element: Element) {
          const explicit = element.getAttribute("role");
          if (explicit) return explicit;
          const tag = element.tagName.toLowerCase();
          if (tag === "a") return "link";
          if (tag === "input") return (element as HTMLInputElement).type || "textbox";
          if (tag === "textarea") return "textbox";
          if (tag === "select") return "combobox";
          return tag;
        },
        nameFor(element: Element) {
          const references = element.getAttribute("aria-labelledby")?.trim().split(/\s+/) ?? [];
          const referenced = references
            .map((id) => document.getElementById(id)?.textContent)
            .join(" ");
          const labels = "labels" in element ? (element as HTMLInputElement).labels : null;
          return (
            referenced.trim() ||
            element.getAttribute("aria-label") ||
            Array.from(labels ?? [], (label) => label.textContent)
              .join(" ")
              .trim() ||
            element.getAttribute("alt") ||
            (element instanceof HTMLInputElement &&
            ["button", "reset", "submit"].includes(element.type)
              ? element.value
              : "") ||
            element.textContent ||
            element.getAttribute("title") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
        },
        score(value: string) {
          const normalized = value.toLowerCase();
          return searchTerms.reduce((total, term) => total + Number(normalized.includes(term)), 0);
        },
      };
      const candidates = document.querySelectorAll(
        "a[href],button,input,textarea,select,[role],[contenteditable='true']",
      );
      const controls = [];
      for (const element of Array.from(candidates)) {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        if (
          style.visibility !== "visible" ||
          rect.width <= 0 ||
          rect.height <= 0 ||
          element.closest("[aria-hidden='true'],[inert]")
        )
          continue;
        const name = helpers.nameFor(element);
        const role = helpers.roleFor(element).slice(0, 100);
        controls.push({ element, rect, name, role, score: helpers.score(`${name} ${role}`) });
        if (!searchTerms.length && controls.length >= 300) break;
      }
      if (searchTerms.length) controls.sort((left, right) => right.score - left.score);
      state.visible.clear();
      const nodes = controls.slice(0, 300).map(({ element, rect, role, name }) => {
        let ref = state.refs.get(element);
        if (!ref) {
          ref = `m${state.prefix}${String(++state.next).padStart(6, "0")}`;
          state.refs.set(element, ref);
        }
        state.visible.set(ref, element);
        return {
          ref,
          role,
          name,
          disabled:
            (element as HTMLButtonElement).disabled === true ||
            element.getAttribute("aria-disabled") === "true",
          x: Math.round(rect.x),
          y: Math.round(rect.y),
        };
      });
      const text = document.body?.innerText ?? "";
      let firstMatch = "";
      let bestScore = 0;
      if (searchTerms.length) {
        for (const line of text.split(/\n+/)) {
          const relevance = helpers.score(line);
          if (relevance <= bestScore) continue;
          firstMatch = line;
          bestScore = relevance;
          if (bestScore === searchTerms.length) break;
        }
      }
      const excerpt =
        firstMatch && !text.startsWith(firstMatch) ? `${firstMatch.slice(0, 1000)}\n${text}` : text;
      return {
        url: location.href,
        title: document.title.slice(0, 300),
        text: excerpt.slice(0, 8000),
        truncated: excerpt.length > 8000,
        nodes,
        untrusted: true as const,
      };
    }, terms);
    let aria = "";
    try {
      aria = (await this.page.locator("body").ariaSnapshot({ timeout: 5000 })).slice(0, 24_000);
    } catch {
      // The visual console remains available when Chromium cannot read an ARIA tree.
    }
    return {
      ...result,
      aria,
      semantic: result.nodes.length > 0,
      pageContext: result.nodes.length ? ("aria" as const) : ("screenshot" as const),
    };
  }

  async element(ref: string) {
    const stale = () =>
      new WorkerError("STALE_REFERENCE", "Read the current page before using this reference.", 409);
    if (!this.references) throw stale();
    const state = await this.references;
    const handle = await state
      .evaluateHandle((value, id) => {
        const element = value.visible.get(id);
        return element?.isConnected ? element : null;
      }, ref)
      .catch(() => {
        throw stale();
      });
    const element = handle.asElement();
    if (element) return element;
    await handle.dispose();
    throw stale();
  }
}
