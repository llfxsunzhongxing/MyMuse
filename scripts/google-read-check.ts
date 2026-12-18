// Live consent with the normal callback, isolated from the user's production database.

import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { createApp } from "../apps/server/src/app.ts";
import { readConnector } from "../apps/server/src/budget.ts";
import { commitment } from "../apps/server/src/commitment.ts";
import { readConfig } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import { followGoals, visibleNotifications } from "../apps/server/src/followup.ts";
import { GoogleAuth } from "../apps/server/src/google-auth.ts";
import { reviewSent } from "../apps/server/src/sent-insights.ts";
import { encryptSecret } from "../packages/integrations/src/vault.ts";

const cfg = readConfig();
if (
  cfg.mode !== "live" ||
  cfg.googleRedirectUri !== "http://localhost:8787/api/google/callback" ||
  !cfg.encryptionKey ||
  !cfg.googleClientId ||
  !cfg.googleClientSecret
)
  throw Error("Check local live OAuth configuration");
encryptSecret("preflight", cfg.encryptionKey);
process.env.MYMUSE_EMBEDDED_DB = "true";
const db = await createStore();
const { app, agent, workspace, platform } = await createApp(db, {
  ...cfg,
  databaseUrl: undefined,
  embeddedDatabase: true,
  infraUrl: undefined,
  agentCoreUrl: undefined,
  computerEnabled: false,
  machineProvider: "fake",
  taskWorkerEnabled: false,
});
const g = new GoogleAuth(db, cfg);
const start = `/check/${randomBytes(16).toString("hex")}`;
let target: URL | undefined;
let running = false;
let message = "";
const send = globalThis.fetch;
globalThis.fetch = async (resource, init) => {
  const host = new URL(resource instanceof Request ? resource.url : String(resource)).hostname;
  try {
    const response = await send(resource, init);
    console.log("provider", host, response.status);
    return response;
  } catch (e) {
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    console.log(
      "network",
      host,
      e instanceof Error ? e.name : "unknown",
      code && /^[A-Z_0-9]+$/.test(code) ? code : "unclassified",
    );
    throw e;
  }
};
const server = serve(
  {
    hostname: "127.0.0.1",
    port: 8787,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.method !== "GET" || url.host !== "localhost:8787")
        return new Response(null, { status: 403 });
      if (url.pathname === "/result")
        return new Response(message, {
          headers: {
            "content-type": "text/plain;charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      if (url.pathname === start && !running) {
        target = new URL((await g.connect("local-user", false)).url);
        return new Response(null, {
          status: 302,
          headers: {
            Location: target.href,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      if (
        url.pathname !== "/api/google/callback" ||
        !target ||
        running ||
        url.searchParams.get("state") !== target.searchParams.get("state")
      )
        return new Response(null, { status: 404 });
      running = true;
      const reply = (s: string) => {
        message = s;
        return new Response(null, {
          status: 303,
          headers: {
            Location: "/result",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      };
      try {
        if (url.searchParams.has("error")) {
          console.log("consent declined");
          return reply("已取消授权。");
        }
        const result = await app.fetch(req);
        console.log("callback", result.status);
        if (!result.ok) return reply("授权未完成，请返回 MyMuse 检查。");
        const saved = await g.tokens("local-user");
        if (!saved) throw Error();
        const replay = await app.request(url.href);
        console.log("replay", replay.status, "refresh available", !!saved.refreshToken);
        const auth = new GoogleAuth(db, cfg, () => saved.expiresAt + 1);
        const token = await auth.accessToken("local-user", saved.connectionId);
        console.log("refresh succeeded");
        const statuses = [];
        for (const [name, endpoint] of [
          ["gmail", "https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=messagesTotal"],
          [
            "calendar-list",
            "https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind",
          ],
          [
            "calendar-events",
            "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1&fields=kind",
          ],
        ]) {
          const res = await readConnector(endpoint, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(15000),
          });
          console.log(name, res.status);
          statuses.push(res.ok);
          await res.body?.cancel();
        }
        const ok = replay.status === 400 && statuses.every(Boolean);
        let report = "Google 只读接口验证成功。";
        if (ok && process.argv.includes("--commitment-preview")) {
          const owner = "local-user";
          const review = await reviewSent(
            db,
            workspace,
            platform,
            owner,
            randomBytes(16).toString("hex"),
          );
          const draft = review.candidates.find((c) => c.layer === "goal");
          console.log("checked", review.checked, "candidate available", !!draft);
          if (draft) {
            const preview = await commitment(agent, owner, {
              action: "plan",
              key: draft.key,
              through: today(Date.now() + 14 * 86400000),
            });
            console.log("calendar slot available", !!preview.slot);
          }
          // Only synthetic commitments may be auto-confirmed in this isolated store.
          const plan = {
            action: "manual",
            value: "验证用：整理测试清单",
            requestId: crypto.randomUUID(),
            through: today(Date.now() + 14 * 86400000),
          };
          const trial = await commitment(agent, owner, plan);
          if (!trial.version) throw Error("missing preview");
          const saved = await commitment(agent, owner, { ...plan, confirm: trial.version });
          if (!saved.slot || !saved.revision) throw Error("missing plan");
          const now = Date.parse(saved.slot.start);
          const persisted = async () =>
            (await db.list<{ topic?: string }>(owner, "notifications")).filter(
              (n) => n.topic === saved.slot?.id,
            ).length;
          await followGoals(db, now - 1);
          if (await persisted()) throw Error("early reminder");
          await followGoals(db, now);
          await followGoals(db, now);
          const notices = async (time: number) =>
            (await visibleNotifications(db, owner, time)).filter((n) => n.topic === saved.slot?.id);
          if ((await notices(now)).length !== 1) throw Error("unexpected notice count");
          const feedback = {
            action: "done",
            key: saved.slot.id,
            revision: saved.revision,
            confirm: true,
          };
          const done = await commitment(agent, owner, feedback);
          const retry = await commitment(agent, owner, feedback);
          if (!done.done || !retry.replayed || retry.revision !== done.revision)
            throw Error("completion replay mismatch");
          for (const days of [1, 3, 7]) {
            const time = now + days * 86400000;
            await followGoals(db, time);
            if ((await notices(time)).length || (await persisted()) !== 1)
              throw Error("completion did not silence reminders");
          }
          console.log("isolated manual plan, reminder and completion passed");
          report =
            (draft ? "真实邮件承诺已预览。" : "未匹配到真实邮件承诺。") +
            "已用测试任务读取真实日历并排期，模拟到期、重复确认及完成后一周内的提醒检查均通过。未写入 Google。";
        }
        if (ok) setTimeout(() => void finish(0), 1500);
        return reply(
          ok
            ? report + "测试会话即将结束，可关闭本页。"
            : "部分接口不可用，请检查 Google API 和授权范围。",
        );
      } catch (e) {
        console.log("check failed", e instanceof Error ? e.name : "unknown");
        return reply("联调未完成，请返回 MyMuse。");
      } finally {
        running = false;
      }
    },
  },
  () => console.log(`Open http://localhost:8787${start}`),
);
async function finish(code: number) {
  server.close();
  await db.close();
  process.exit(code);
}
setTimeout(() => void finish(1), 15 * 60 * 1000).unref();
