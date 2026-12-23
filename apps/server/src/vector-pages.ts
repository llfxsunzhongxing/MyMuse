import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { budget } from "./budget.ts";
import { internalJson, runtimeSpiffeId } from "./service-client.ts";

// A manifest is always reconstructed from this caller's authorized labels, never
// from the last successful query. Default to per-process randomness without an explicit scope and key.
const secret = randomBytes(32);
type Row = { label: string };
type Page = { digest: string; indices: number[]; prefix: string };
const bodyFor = (rows: Row[], page: Pick<Page, "prefix" | "indices">) =>
  page.prefix + JSON.stringify(page.indices.map((i) => rows[i].label));
function pageNamespace(scope?: string) {
  const key = process.env.MYMUSE_VECTOR_PAGE_KEY;
  return scope && key && /^[a-f0-9]{64}$/i.test(key)
    ? createHmac("sha256", Buffer.from(key, "hex"))
        .update("mymuse/pages/v1:" + scope)
        .digest()
    : secret;
}
function partition(rows: Row[], namespace: Buffer) {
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
        .update(namespace)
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
const manifests = new WeakMap<object, { namespace: Buffer; pages: Page[] }>();
const pending = new Map<string, Promise<void>>();
// A job owns only immutable publication work, never a query result. Readers
// of a snapshot wait independently, then re-check the service manifest.
const publishing = new WeakMap<object, { url: string; done: Promise<void> }>();
let activeJobs = 0;
async function waitUntil<T>(work: Promise<T>, end: number) {
  const parent = budget.getStore();
  parent?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        cancel = () => reject(parent?.reason);
        parent?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(
          () => reject(Error("Vector budget exhausted")),
          Math.max(0, end - performance.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (cancel) parent?.removeEventListener("abort", cancel);
  }
}
export async function pageScores(
  url: string,
  query: string,
  rows: Row[],
  timeoutMs: number,
  snapshot?: object,
  coldMs = timeoutMs,
  valid?: () => Promise<boolean>,
  scope?: string,
) {
  const start = performance.now();
  let end = start + timeoutMs;
  const traceId = randomUUID();
  const namespace = pageNamespace(scope);
  const cached = snapshot && manifests.get(snapshot);
  const pages = cached?.namespace.equals(namespace) ? cached.pages : partition(rows, namespace);
  if (snapshot) manifests.set(snapshot, { namespace, pages });
  const manifest = pages.map((p) => p.digest);
  async function post(
    path: "lookup" | "pages",
    body: object,
    retry = false,
    deadline = end,
  ): Promise<Record<string, unknown>> {
    const timeoutMs = Math.floor(deadline - performance.now());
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
    if (!res) return post(path, body, true, deadline);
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
    const running = snapshot && publishing.get(snapshot);
    if (running?.url === url) await waitUntil(running.done, end);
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
    // A request can finish its lookup after another reader started filling.
    const joined = snapshot && publishing.get(snapshot);
    if (joined?.url === url) {
      await waitUntil(joined.done, end);
      continue;
    }
    // Only a confirmed large cache miss can use the cold budget. Both
    // deadlines start at entry. Never reset the clock on retries.
    const bulk = changed.length >= 128 || (changed.length >= 64 && namespace !== secret);
    if (attempt === 0 && bulk && performance.now() < end) end = start + Math.max(coldMs, timeoutMs);
    // Overlap transfer/JSON decoding with the single Python matrix writer.
    // At most two batches in flight. Only validated live snapshots may
    // continue past the foreground deadline, still within the parent budget.
    const recover =
      snapshot &&
      valid &&
      bulk &&
      activeJobs < 2 &&
      !publishing.has(snapshot) &&
      performance.now() < end;
    // The caller can sort/truncate its candidate array immediately after
    // fallback. Keep the original positional mapping for deferred batches.
    const source = recover ? rows.slice() : rows;
    const publishEnd = recover ? start + 30000 : end;
    async function batchAt(i: number) {
      budget.getStore()?.throwIfAborted();
      if (recover && !(await waitUntil(valid(), publishEnd))) throw Error("Stale vector snapshot");
      const batch = changed.slice(i, i + 8);
      const key = JSON.stringify([url, ...batch.map((p) => p.digest)]);
      let upload = pending.get(key);
      if (!upload) {
        upload = post(
          "pages",
          {
            pages: batch.map((p) => ({ digest: p.digest, payload: bodyFor(source, p) })),
          },
          false,
          publishEnd,
        )
          .then(() => {})
          .finally(() => pending.delete(key));
        pending.set(key, upload);
      }
      await waitUntil(upload, publishEnd);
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
    if (recover && snapshot) {
      activeJobs++;
      const done = Promise.allSettled([pump(), pump()])
        .then((results) => {
          for (const result of results) if (result.status === "rejected") throw result.reason;
        })
        .finally(() => {
          publishing.delete(snapshot);
          activeJobs--;
        });
      publishing.set(snapshot, { url, done });
      // Observe late errors even after all readers time out or are cancelled.
      const events = channel("mymuse.vector.recovery");
      void done.then(
        () =>
          events.publish({
            status: "complete",
            pages: changed.length,
            elapsedMs: Math.round(performance.now() - start),
          }),
        () =>
          events.publish({ status: "stopped", elapsedMs: Math.round(performance.now() - start) }),
      );
      await waitUntil(done, end);
    } else await Promise.all([pump(), pump()]);
  }
  throw Error("Incomplete vector snapshot");
}
