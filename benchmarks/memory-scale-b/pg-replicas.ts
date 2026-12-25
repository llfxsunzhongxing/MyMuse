// Two independent application processes share just the isolated PG and BGE
// endpoints. Synchronize each first query and both hot passes, never user writes.
import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { databaseUrl } from "./pg-sandbox.ts";

assert(/^\/mymuse_capacity100k(?:v4)?$/.test(new URL(databaseUrl).pathname));
const count = Number(process.env.MYMUSE_BENCH_SAMPLES ?? 96);
assert(Number.isInteger(count) && count >= 96 && count <= 1200);
const steps = ["cold", "hot-1", "hot-4"];
const waiting = new Set<number>();
let step = 0;
const children: ChildProcess[] = [];
const start = Date.now();
const boot = new Map<number, number>();
const finishes: number[] = [];
const rss: number[] = [];
const build = new Set<string>();
const completion = [0, 1].map(
  (id) =>
    new Promise<void>((resolve, reject) => {
      const child = fork(
        new URL("./pg-capacity-http.ts", import.meta.url),
        ["--scoped", "--replica"],
        {
          env: { ...process.env, MYMUSE_BENCH_WRITES: "0" },
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      );
      children.push(child);
      let ready = false,
        cold = false,
        ended = false,
        hot = 0;
      child.once("error", reject);
      child.on("message", (value: unknown) => {
        try {
          const row = value as Record<string, unknown>;
          assert(!ended);
          if (row.kind === "wait") {
            assert(step < steps.length && row.step === steps[step] && !waiting.has(id) && ready);
            waiting.add(id);
            if (waiting.size === 2) {
              const release = steps[step++];
              waiting.clear();
              for (const peer of children) peer.send(release);
            }
            return;
          }
          assert.equal(row.kind, "row");
          switch (row.stage) {
            case "ready":
              assert.equal((row.inventory as { facts: number }).facts, 100000);
              build.add(JSON.stringify(row.build));
              ready = true;
              break;
            case "boot":
              assert(ready && !boot.has(id));
              boot.set(id, Number(row.beganMs));
              finishes.push(Number(row.completedMs) - start);
              break;
            case "cold":
              assert(
                boot.has(id) &&
                  Number(row.coldMs) > 0 &&
                  (row.indexes as string[]).includes("memory_bounded_ivf"),
              );
              cold = true;
              break;
            case "http":
              assert(
                cold && row.concurrency === [1, 4][hot++] && (row.ms as { n: number }).n === count,
              );
              break;
            case "end":
              assert(cold && hot === 2 && row.issued === 2 * count + 9);
              for (const k of [
                "errors",
                "degraded",
                "paused",
                "outstanding",
                "stale",
                "crossScope",
              ])
                assert.equal(row[k], 0);
              assert(Number(row.peak) > 0 && Number(row.processPeakKiB) > 0);
              rss.push(Number(row.processPeakKiB));
              ended = true;
              break;
          }
          console.log(JSON.stringify({ ...row, replica: id }));
        } catch (e) {
          reject(e);
        }
      });
      child.once("close", (code) => {
        if (code === 0 && ended) resolve();
        else reject(new Error("Replica " + id + " incomplete, exit " + code));
      });
    }),
);
let timer: ReturnType<typeof setTimeout> | undefined;
try {
  await Promise.race([
    Promise.all(completion),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Replica deadline")), 360_000);
    }),
  ]);
  assert(step === steps.length && boot.size === 2 && build.size === 1 && rss.length === 2);
  const skewMs = Math.abs(boot.get(0)! - boot.get(1)!);
  assert(skewMs < 1000, "Cold requests were not concurrent");
  console.log(
    JSON.stringify({
      stage: "joined",
      replicas: 2,
      requests: 2 * (2 * count + 9),
      skewMs,
      wallToFirstMs: finishes.sort((a, b) => a - b),
      nodePeakKiB: rss.sort((a, b) => a - b),
      wallMs: Date.now() - start,
      totalConcurrency: [2, 8],
      writes: 0,
    }),
  );
} finally {
  clearTimeout(timer);
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) child.kill();
}
