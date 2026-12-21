import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

// A manifest is always reconstructed from this caller's authorized labels, never
// from the last successful query. Randomize page references per Node process.
const secret = randomBytes(32);
type Row = { label: string };
type Page = { digest: string; indices: number[]; prefix: string };
const bodyFor = (rows: Row[], page: Pick<Page, "prefix" | "indices">) =>
  page.prefix + JSON.stringify(page.indices.map((i) => rows[i].label));
function partition(rows: Row[]) {
  const buckets = Array.from({ length: 512 }, () => [] as number[]);
  rows.forEach(({ label }, i) => {
    let n = 2166136261;
    for (let j = 0; j < label.length; j++) n = Math.imul(n ^ label.charCodeAt(j), 16777619);
    buckets[(n ^ (n >>> 16)) & 511].push(i);
  });
  const pages: Page[] = [];
  for (const [bucket, ids] of buckets.entries()) {
    for (let i = 0; i < ids.length; i += 256) {
      const prefix = createHash("sha256")
        .update(secret)
        .update(bucket + "/" + i)
        .digest("hex")
        .slice(0, 32);
      const indices = ids.slice(i, i + 256);
      const digest = createHash("sha256").update(bodyFor(rows, { prefix, indices })).digest("hex");
      pages.push({ digest, prefix, indices });
    }
  }
  return pages;
}
// Token belongs to an immutable, ordered snapshot, never a mutable list of scores.
const manifests = new WeakMap<object, Page[]>();
const pending = new Map<string, Promise<void>>();
export async function pageScores(
  url: string,
  query: string,
  rows: Row[],
  timeoutMs: number,
  snapshot?: object,
  coldMs = timeoutMs,
) {
  const start = performance.now();
  let end = start + timeoutMs;
  const traceId = randomUUID();
  const pages = (snapshot && manifests.get(snapshot)) ?? partition(rows);
  if (snapshot) manifests.set(snapshot, pages);
  const manifest = pages.map((p) => p.digest);
  async function post(
    path: "lookup" | "pages",
    body: object,
    retry = false,
  ): Promise<Record<string, unknown>> {
    const timeoutMs = Math.floor(end - performance.now());
    if (timeoutMs <= 0) throw Error("Vector budget exhausted");
    const started = performance.now();
    const res = await internalJson<Record<string, unknown>>(url, "/v1/memory/" + path, {
      traceId,
      spiffeId: runtimeSpiffeId(),
      timeoutMs,
      freshConnection: retry,
      body,
    }).catch((error: unknown) => {
      // A pooled socket may expire during a large snapshot rebuild. Only
      // reads and immutable content-addressed publishes are replayable.
      if (retry || (error as NodeJS.ErrnoException)?.code !== "ECONNRESET") throw error;
      return null;
    });
    if (!res) return post(path, body, true);
    if (res.status !== 200) throw Error("Vector service unavailable");
    const events = channel("mymuse.vector.pages");
    if (events.hasSubscribers)
      events.publish({
        elapsedMs: performance.now() - started,
        bytes: Buffer.byteLength(JSON.stringify(body)),
        pages: path === "pages" ? (body as { pages: unknown[] }).pages.length : 0,
        encoded: res.body.encoded ?? 0,
      });
    return res.body;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await post("lookup", { query, pages: manifest });
    if (typeof result.scores === "string") {
      const buf = Buffer.from(result.scores, "base64");
      if (buf.length !== rows.length * 4) throw Error("Invalid vector result size");
      const scores = new Array<number>(rows.length);
      let offset = 0;
      for (const p of pages)
        for (const i of p.indices) {
          const s = buf.readFloatLE(offset);
          offset += 4;
          if (!Number.isFinite(s) || Math.abs(s) > 1.001) throw Error("Invalid similarity");
          scores[i] = s;
        }
      return scores;
    }
    if (!Array.isArray(result.missing) || !result.missing.length || attempt === 2) break;
    const missing = new Set(result.missing);
    const changed = pages.filter((p) => missing.has(p.digest));
    if (changed.length !== missing.size) throw Error("Unknown vector page");
    // Only a confirmed large cache miss can use the cold budget. Both
    // deadlines start at entry. Never reset the clock on retries.
    if (attempt === 0 && changed.length >= 128 && performance.now() < end)
      end = start + Math.max(coldMs, timeoutMs);
    // Overlap transfer/JSON decoding with the single Python matrix writer.
    // At most two batches in flight, under the original absolute deadline.
    async function batchAt(i: number) {
      const batch = changed.slice(i, i + 8);
      const key = JSON.stringify([url, ...batch.map((p) => p.digest)]);
      let upload = pending.get(key);
      if (!upload) {
        upload = post("pages", {
          pages: batch.map((p) => ({ digest: p.digest, payload: bodyFor(rows, p) })),
        })
          .then(() => {})
          .finally(() => pending.delete(key));
        pending.set(key, upload);
      }
      // A coalesced upload can belong to a caller with a much longer deadline.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          upload,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(Error("Vector budget exhausted")),
              Math.max(0, end - performance.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    let cursor = 0;
    async function pump() {
      while (cursor < changed.length) {
        const i = cursor;
        cursor += 8;
        try {
          await batchAt(i);
        } catch (error) {
          cursor = changed.length;
          throw error;
        }
      }
    }
    await Promise.all([pump(), pump()]);
  }
  throw Error("Incomplete vector snapshot");
}
