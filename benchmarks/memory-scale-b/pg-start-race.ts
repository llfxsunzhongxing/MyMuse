// Delay access to the real encoder without editing the service or host cache.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { createStore } from "../../apps/server/src/db.ts";
import { preparePg } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";
import { trackVectorSql } from "./pg-query-stats.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const encoder = new URL(process.env.MYMUSE_BENCH_URL!);
assert(encoder.hostname === "127.0.0.1" && encoder.protocol === "http:" && encoder.port);
assert(new URL(databaseUrl).pathname === "/mymuse_capacity1m");
if (process.send) {
  const db = await createStore({ databaseUrl });
  try {
    const start = once(process, "message");
    process.send("ready");
    const [address] = await start;
    assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);
    const begin = performance.now();
    const models = await Promise.all(Array.from({ length: 8 }, () => preparePg(db, address)));
    assert.equal(new Set(models).size, 1);
    const prepared = performance.now() - begin;
    const stats = trackVectorSql(db, () => ({ index: 0 }));
    await Promise.all(
      ["请查本周的项目周会", "体检有哪些记录？", "团队午餐有哪些安排？", "查询报销材料"].map(
        async (text) => {
          const reply = await suggest(db, "local-user", { text }, address);
          assert(
            reply.retrieval?.bounded && !reply.retrieval.degraded && !reply.retrieval.actionsPaused,
          );
        },
      ),
    );
    const vector = stats(true);
    assert(vector.count >= 4 && !vector.unbudgeted && !vector.cancellations && !vector.failures);
    process.send({ prepared, elapsed: performance.now() - begin, vector, model: models[0] });
  } finally {
    await db.close();
    process.disconnect();
  }
} else {
  const relay = createServer((client) => {
    const peer = connect(Number(encoder.port), "127.0.0.1");
    client.on("error", () => peer.destroy());
    peer.on("error", () => client.destroy());
    client.on("close", () => peer.destroy());
    peer.on("close", () => client.destroy());
    client.pipe(peer).pipe(client);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const a = relay.address();
  assert(a && typeof a !== "string");
  await new Promise<void>((resolve) => relay.close(() => resolve()));
  const children = Array.from({ length: 3 }, () => fork(new URL(import.meta.url)));
  const timer = setTimeout(() => {
    for (const child of children) child.kill();
  }, 60000);
  try {
    const done = children.map((child) => once(child, "exit"));
    const message = (i: number) =>
      Promise.race([
        once(children[i], "message"),
        done[i].then(() => {
          throw Error("Child exited early");
        }),
      ]);
    const ready = await Promise.all(children.map((_, i) => message(i)));
    assert(ready.every(([m]) => m === "ready"));
    const reports = children.map((_, i) => message(i));
    for (const child of children) child.send("http://127.0.0.1:" + a.port);
    const open = setTimeout(() => relay.listen(a.port, "127.0.0.1"), 4200);
    try {
      const rows = (await Promise.all(reports)).map(([r]) => r);
      assert.equal(new Set(rows.map((r) => r.model)).size, 1);
      assert((await Promise.all(done)).every(([code]) => code === 0));
      console.log(JSON.stringify({ delayMs: 4200, rows }));
    } finally {
      clearTimeout(open);
    }
  } finally {
    clearTimeout(timer);
    for (const child of children) if (child.exitCode === null) child.kill();
    relay.close();
  }
}
