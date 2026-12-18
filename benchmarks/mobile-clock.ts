import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApp } from "../apps/server/src/app.ts";
import { commitment } from "../apps/server/src/commitment.ts";
import { createStore } from "../apps/server/src/db.ts";
import { visibleNotifications } from "../apps/server/src/followup.ts";
import { remember } from "../apps/server/src/personal.ts";

process.env.MYMUSE_EMBEDDED_DB = "true";
process.env.MYMUSE_PUSH = "false";
const dir = await mkdtemp(join(tmpdir(), "mymuse-clock-"));
const db = await createStore();
const { agent } = await createApp(db, {
  mode: "sample",
  host: "127.0.0.1",
  port: 8787,
  publicUrl: "http://localhost:8787",
  allowedOrigins: [],
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  agentBackend: "model",
  dataDir: dir,
  computerEnabled: false,
});
try {
  const owner = "clock-check",
    key = "承诺:000000000000000000000001";
  const start = Date.now(),
    due = start + 10000;
  const hour = new Date(start + 8 * 3600000).getUTCHours();
  if (hour < 8 || hour >= 23 || new Date(start + 8 * 3600000 + 90000).getUTCHours() === 23)
    throw Error("Run outside quiet hours, 08:00–22:58 Beijing");
  const f = await remember(db, owner, {
    key,
    layer: "goal",
    value: "隔离计时测试",
    due: new Date(due).toISOString(),
    expected: 0,
  });
  agent.start();
  const notices = () => visibleNotifications(db, owner);
  await wait(2500);
  assert.equal((await notices()).length, 0);
  while (Date.now() - start < 85000 && !(await notices()).length) await wait(500);
  const [notice] = await notices();
  assert.ok(notice && Date.parse(notice.createdAt) >= due);
  const input = { action: "done", key, revision: f.revision, confirm: true };
  await commitment(agent, owner, input);
  assert.ok((await commitment(agent, owner, input)).replayed);
  await wait(62500);
  assert.equal((await notices()).length, 0);
  assert.equal((await db.list(owner, "notifications")).length, 1);
  console.log(
    JSON.stringify({
      synthetic: true,
      realClock: true,
      elapsedMs: Date.now() - start,
      lagMs: Date.parse(notice.createdAt) - due,
      visibleAfter: 0,
      total: 1,
    }),
  );
} finally {
  await agent.stop();
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
