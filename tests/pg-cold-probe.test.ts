import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { preparePg } from "../apps/server/src/pg-memory.ts";

test("cold model preparation shares one probe and forgets failed initialization", async (t) => {
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const db = {} as Store;
  const waiting = Array.from({ length: 32 }, () => preparePg(db, url));
  await assert.rejects(preparePg(db, url + "/another"), /Different embedding/);
  const outcomes = await Promise.allSettled(waiting);
  assert(outcomes.every((x) => x.status === "rejected"));
  assert.equal(calls, 1);
  await assert.rejects(preparePg(db, url), /Embedding unavailable/);
  assert.equal(calls, 2);
});
