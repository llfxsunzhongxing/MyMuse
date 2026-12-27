// One ephemeral USB test session. No Google account, persistent store or real task data.

import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { serve } from "@hono/node-server";

const dataDir = await mkdtemp(join(tmpdir(), "mymuse-usb-"));
process.chdir(dataDir); // Avoid auto-loading the personal .env.
const { createApp } = await import("../apps/server/src/app.ts");
const { createStore } = await import("../apps/server/src/db.ts");
const { remember } = await import("../apps/server/src/personal.ts");
const { pushSettings } = await import("../apps/server/src/push.ts");
const send = process.argv.includes("--send");
const offline = process.argv.includes("--offline");
if (offline && send) throw Error("Offline verification cannot send pushes");
process.env.MYMUSE_EMBEDDED_DB = "true";
process.env.MYMUSE_PUSH = String(send);
const owner = "local-user";
const secret = randomBytes(32).toString("base64");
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
  dataDir,
  computerEnabled: false,
  encryptionKey: secret,
});
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 18787 });
let stop = false;
process.once("SIGINT", () => {
  stop = true;
});
try {
  const response = await fetch(publicUrl + "/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!response.ok) throw Error("Session check failed");
  const headers = { Authorization: "Bearer " + (await response.json()).token };
  const check = await fetch(publicUrl + "/api/personal/push", { headers });
  if (!check.ok || (await check.json()).enabled !== send) throw Error("Push check failed");
  await fetch(publicUrl + "/api/session", { method: "DELETE", headers });
  console.log("USB API ready", { send });
  if (offline) {
    const key = "承诺:" + randomBytes(12).toString("hex");
    const saved = await remember(db, owner, {
      key,
      layer: "goal",
      value: "离线反馈验证",
      due: new Date(Date.now() + 3600000).toISOString(),
      expected: 0,
    });
    console.log("Sample agenda ready");
    const end = Date.now() + 15 * 60000;
    let synced = 0;
    let verified = false;
    while (!stop && Date.now() < end) {
      const {
        rows: [row],
      } = await db.query<{ completed: number; matched: number }>(
        `
 SELECT count(*)::int AS completed,
 count(*) FILTER(WHERE (data->>'completedFrom')::int=$3)::int AS matched
 FROM personal_events WHERE owner=$1 AND fact_key=$2 AND data->>'status'='done'`,
        [owner, key, saved.revision],
      );
      if (row.completed > 1 || row.completed !== row.matched)
        throw Error("Unexpected completion history");
      if (row.completed === 1) {
        if (!synced) {
          synced = Date.now();
          console.log("Original revision completed");
        }
        if (Date.now() - synced > 35000) {
          verified = true;
          console.log("PASS: one completion after two foreground retry intervals");
          break;
        }
      }
      await wait(1000);
    }
    if (!verified || stop) throw Error("Offline feedback verification incomplete");
  }
  if (send) {
    const end = Date.now() + 30 * 60_000;
    let scheduled = false;
    let last = "";
    while (!stop && Date.now() < end) {
      const stats = await pushSettings(db, owner, secret);
      const { attempts, accepted, opened, failed, completed } = stats;
      const summary = JSON.stringify({
        devices: stats.devices.length,
        attempts,
        accepted,
        opened,
        failed,
        completed,
      });
      if (summary !== last) console.log(summary);
      last = summary;
      if (!scheduled && stats.devices.length) {
        if (stats.devices.length !== 1) throw Error("Expected one test phone");
        const due = Date.now() + 30_000;
        const hour = new Date(due + 8 * 3600_000 + 60_000).getUTCHours();
        if (hour < 8 || hour >= 23) throw Error("Outside reminder hours");
        await remember(db, owner, {
          key: "承诺:" + randomBytes(12).toString("hex"),
          layer: "goal",
          value: "安卓通知测试 · 收到后点完成",
          due: new Date(due).toISOString(),
          expected: 0,
        });
        scheduled = true;
        agent.start();
        console.log("Test task scheduled. Lock your phone now.");
      }
      await wait(2000);
    }
  }
} finally {
  server.close();
  await agent.stop();
  await db.close();
}
