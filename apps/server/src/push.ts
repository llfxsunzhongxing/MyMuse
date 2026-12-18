import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { decryptSecret, encryptSecret } from "../../../packages/integrations/src/vault.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { visibleNotifications } from "./followup.ts";

type Device = { id: string; secret: string; since: number };
type Delivery = {
  id: string;
  device: string;
  created: number;
  status: "sending" | "ticket" | "accepted" | "failed" | "unknown";
  ticket?: string;
  opened?: boolean;
  openedAt?: number;
  receiptAt?: number;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const input = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("enable"),
      token: z.string().regex(/^(Expo|Exponent)PushToken\[[\w-]{10,180}\]$/),
    })
    .strict(),
  z.object({ action: z.literal("disable"), device: z.string().length(64) }).strict(),
  z.object({ action: z.literal("opened"), id: z.string().length(64), proof: z.uuid() }).strict(),
]);
export async function pushSettings(
  db: Store,
  owner: string,
  key: string | undefined,
  raw?: unknown,
) {
  let registered: string | undefined;
  if (raw !== undefined) {
    const data = input.parse(raw);
    if (data.action === "enable") {
      if (!key || process.env.MYMUSE_PUSH !== "true")
        throw new AppError("请先配置服务端手机推送", 503);
      const id = hash(data.token);
      const device = { id, secret: encryptSecret(data.token, key), since: Date.now() };
      // A second enable must not skip a notice created between registration and delivery.
      await db.query(
        `INSERT INTO records(owner,kind,id,data) VALUES($1,'push-device',$2,$3::jsonb)
        ON CONFLICT(owner,kind,id) DO UPDATE SET updated_at=now(),
        data=records.data || jsonb_build_object('renewed', (excluded.data->>'since')::bigint)`,
        [owner, id, JSON.stringify(device)],
      );
      registered = id;
    }
    if (data.action === "disable") await db.remove(owner, "push-device", data.device);
    if (data.action === "opened") {
      const saved = await db.query(
        `UPDATE records SET
        data=data || jsonb_build_object('opened',true,'openedAt',coalesce((data->>'openedAt')::bigint,$4::bigint)),
        updated_at=now() WHERE owner=$1 AND kind='push-log' AND id=$2 AND data->>'proof'=$3 RETURNING id`,
        [owner, data.id, hash(data.proof), Date.now()],
      );
      if (!saved.rows.length) throw new AppError("推送记录不存在", 404);
    }
  }
  const {
    rows: [usage],
  } = await db.query<{ activeDays: number; scheduled: number; completed: number }>(
    `
    SELECT count(distinct (known_at AT TIME ZONE 'Asia/Shanghai')::date)::int AS "activeDays",
    count(*) filter(where data->>'status'='active' and data ? 'due')::int AS scheduled,
    count(*) filter(where data->>'status'='done')::int AS completed
    FROM personal_events WHERE owner=$1 AND agent_id='default' AND fact_key LIKE '承诺:%'
    AND data->>'layer'='goal' AND known_at>=now()-interval '30 days'`,
    [owner],
  );
  const log = await db.list<Delivery>(owner, "push-log");
  const devices = await db.list<Device>(owner, "push-device");
  const rows = log.filter((r) => Date.now() - r.created < 30 * 86400000);
  return {
    ...usage,
    device: registered,
    enabled: !!key && process.env.MYMUSE_PUSH === "true",
    devices: devices.map((d) => d.id),
    attempts: rows.length,
    pending: rows.filter((r) => r.status === "ticket" || r.status === "sending").length,
    accepted: rows.filter((r) => r.status === "accepted").length,
    opened: rows.filter((r) => r.opened).length,
    failed: rows.filter((r) => ["failed", "unknown"].includes(r.status)).length,
  };
}
async function expo(route: string, body: unknown, send: typeof fetch) {
  const token = process.env.EXPO_ACCESS_TOKEN;
  const res = await send("https://exp.host/--/api/v2/push/" + route, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Error("Push provider unavailable");
  return (await res.json()).data;
}
export async function deliverPush(
  db: Store,
  key: string | undefined,
  now = Date.now(),
  send = fetch,
) {
  if (!key || process.env.MYMUSE_PUSH !== "true") return;
  const minute = 60000;
  await db.query(
    "DELETE FROM records WHERE kind='push-log' AND updated_at<now()-interval '30 days'",
  );
  const jobs = await db.scan<Delivery>("push-log");
  for (const { owner, value: r } of jobs) {
    if (
      (r.status === "sending" && now - r.created > minute) ||
      (r.status === "ticket" && now - r.created > 24 * 60 * minute)
    ) {
      await db.compareAndSwap(owner, "push-log", r.id, { status: r.status }, { status: "unknown" });
    }
  }
  const pending = jobs
    .filter(
      ({ value: r }) =>
        r.status === "ticket" &&
        r.ticket &&
        now - r.created >= 15 * minute &&
        now - r.created <= 1440 * minute,
    )
    .slice(0, 300);
  if (pending.length) {
    const receipts = await expo(
      "getReceipts",
      { ids: pending.map((j) => j.value.ticket) },
      send,
    ).catch(() => null);
    for (const { owner, value: r } of pending) {
      const receipt = receipts?.[r.ticket ?? ""];
      if (!receipt) continue;
      await db.compareAndSwap(
        owner,
        "push-log",
        r.id,
        { status: "ticket" },
        { status: receipt.status === "ok" ? "accepted" : "failed", receiptAt: now },
      );
      if (receipt.details?.error === "DeviceNotRegistered")
        await db.query(
          "DELETE FROM records WHERE owner=$1 AND kind='push-device' AND id=$2 AND coalesce(data->>'renewed',data->>'since')::bigint<=$3",
          [owner, r.device, r.created],
        );
    }
  }
  for (const { owner, value: d } of await db.scan<Device>("push-device")) {
    const hour = new Date(now + 8 * 3600000).getUTCHours();
    if (hour < 8 || hour >= 23) continue;
    const visible = await visibleNotifications(db, owner, now);
    for (const n of visible) {
      const at = Date.parse(n.createdAt);
      if (
        !n.topic?.startsWith("承诺:") ||
        n.read ||
        n.feedback === "dismissed" ||
        at < d.since ||
        now - at > 60 * minute ||
        at > now
      )
        continue;
      const id = hash(d.id + "/" + n.id),
        proof = randomUUID();
      const claimed = await db.insertIfAbsent(owner, "push-log", {
        id,
        device: d.id,
        created: now,
        status: "sending",
        proof: hash(proof),
      });
      if (!claimed) continue;
      try {
        const current = await db.get<Device>(owner, "push-device", d.id);
        if (
          current?.secret !== d.secret ||
          !(await visibleNotifications(db, owner, now)).some((r) => r.id === n.id && !r.read)
        )
          throw Error("stale");
        const result = await expo(
          "send",
          [
            {
              to: decryptSecret(d.secret, key),
              title: "MyMuse",
              body: "有待跟进的任务，点按查看。",
              sound: "default",
              ttl: Math.max(1, Math.floor((at + 60 * minute - now) / 1000)),
              channelId: "commitments",
              data: { id, proof },
            },
          ],
          send,
        );
        const ticket = result?.[0];
        await db.compareAndSwap(
          owner,
          "push-log",
          id,
          { status: "sending" },
          ticket?.status === "ok" && typeof ticket.id === "string"
            ? { status: "ticket", ticket: ticket.id }
            : { status: "failed" },
        );
        if (ticket?.details?.error === "DeviceNotRegistered")
          await db.query(
            "DELETE FROM records WHERE owner=$1 AND kind='push-device' AND id=$2 AND data->>'secret'=$3 AND coalesce(data->>'renewed',data->>'since')::bigint<=$4",
            [owner, d.id, d.secret, now],
          );
      } catch {
        // Unknown delivery must never be resent automatically.
        await db.compareAndSwap(
          owner,
          "push-log",
          id,
          { status: "sending" },
          { status: "unknown" },
        );
      }
    }
  }
}
