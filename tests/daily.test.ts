import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { Auth } from "../apps/server/src/auth.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { GoogleAuth } from "../apps/server/src/google-auth.ts";

test("daily USB code expires, requires opt-in and only opens one session under contention", async (t) => {
  const db = await createStore();
  const old = process.env.MYMUSE_USB_LOGIN;
  t.after(async () => {
    if (old === undefined) delete process.env.MYMUSE_USB_LOGIN;
    else process.env.MYMUSE_USB_LOGIN = old;
    await db.close();
  });
  const accessKey = randomBytes(32).toString("hex");
  const a = new Auth(db, { mode: "live", accessKey } as Config, "test");
  const code = "000123456789";
  const hash = createHmac("sha256", accessKey)
    .update("usb:" + code)
    .digest("hex");
  const set = (until: number) => db.put("system", "usb-login", { id: "current", hash, until });
  process.env.MYMUSE_USB_LOGIN = "true";
  await set(Date.now() - 1);
  await assert.rejects(a.session(code));
  await set(Date.now() + 60000);
  process.env.MYMUSE_USB_LOGIN = "false";
  await assert.rejects(a.session(code));
  process.env.MYMUSE_USB_LOGIN = "true";
  await assert.rejects(a.session("000123456788"));
  const attempts = await Promise.allSettled([a.session(code), a.session(code)]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  await assert.rejects(a.session(code));
  const first = await a.session(accessKey);
  const renewed = await a.session(accessKey);
  assert.notEqual(first.token, renewed.token);
  assert.match(first.feedbackScope, /^[a-f0-9]{64}$/);
  assert.equal(first.feedbackScope, renewed.feedbackScope);
  const other = new Auth(db, { mode: "live", accessKey } as Config, "other");
  assert.notEqual((await other.session(accessKey)).feedbackScope, first.feedbackScope);
});

test("calendar consent excludes Gmail, writing and incremental grants, and requires offline access", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const config = {
    googleClientId: "test",
    googleClientSecret: "test",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    encryptionKey: randomBytes(32).toString("base64"),
  } as Config;
  const auth = new GoogleAuth(db, config);
  let offline = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("oauth2.googleapis.com"))
      return Response.json({
        access_token: "mock",
        expires_in: 3600,
        ...(offline ? { refresh_token: "refresh" } : {}),
      });
    assert.match(url, /calendarList\/primary/);
    return Response.json({ id: "primary@example.com" });
  });
  for (const valid of [false, true]) {
    offline = valid;
    const params = new URL((await auth.connect("user", false, true)).url).searchParams;
    assert.equal(params.get("include_granted_scopes"), "false");
    assert.deepEqual(params.get("scope")?.split(" "), [
      "https://www.googleapis.com/auth/calendar.events.readonly",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    ]);
    const result = auth.callback(params.get("state") ?? "", "test");
    if (!valid) await assert.rejects(result, /offline/);
    else await result;
  }
  assert.equal((await new GoogleAuth(db, config).tokens("user"))?.refreshToken, "refresh");
});
test("device binding survives database reopen and is removed only for its owner", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pushSettings } = await import("../apps/server/src/push.ts");
  const { decryptSecret } = await import("../packages/integrations/src/vault.ts");
  const dataDir = await mkdtemp(join(tmpdir(), "mymuse-binding-"));
  const key = randomBytes(32).toString("base64");
  const token = "ExpoPushToken[test-device-1234]";
  const old = process.env.MYMUSE_PUSH;
  process.env.MYMUSE_PUSH = "true";
  t.after(async () => {
    if (old === undefined) delete process.env.MYMUSE_PUSH;
    else process.env.MYMUSE_PUSH = old;
    await rm(dataDir, { recursive: true, force: true });
  });
  const first = await createStore({ dataDir });
  try {
    for (let i = 0; i < 2; i++)
      await pushSettings(first, "owner", key, { action: "enable", token });
  } finally {
    await first.close();
  }
  const db = await createStore({ dataDir });
  try {
    const { devices } = await pushSettings(db, "owner", key);
    assert.equal(devices.length, 1);
    const record = await db.get<{ secret: string }>("owner", "push-device", devices[0]);
    assert.ok(record);
    assert.ok(!JSON.stringify(record).includes(token));
    assert.equal(decryptSecret(record.secret, key), token);
    await pushSettings(db, "other", key, { action: "disable", device: devices[0] });
    assert.equal((await pushSettings(db, "owner", key)).devices.length, 1);
    await pushSettings(db, "owner", key, { action: "disable", device: devices[0] });
    assert.equal((await pushSettings(db, "owner", key)).devices.length, 0);
  } finally {
    await db.close();
  }
});
