import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { GoogleAuth } from "../apps/server/src/google-auth.ts";
import { remember } from "../apps/server/src/personal.ts";
import { eventDraftSchema } from "../packages/domain/src/index.ts";
import { GoogleClient, OutcomeUnknownError } from "../packages/integrations/src/google.ts";

const config = {
  googleClientId: "test",
  googleClientSecret: "test",
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  encryptionKey: randomBytes(32).toString("base64"),
} as Config;
test("Google simulated consent: read only, one callback, encrypted storage, concurrent refresh and rotation", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const g = new GoogleAuth(db, config);
  const url = new URL((await g.connect("owner", false)).url);
  const state = url.searchParams.get("state") ?? "";
  assert.equal(url.searchParams.get("redirect_uri"), config.googleRedirectUri);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(
    url.searchParams
      .get("scope")
      ?.split(" ")
      .every((s) => s.endsWith(".readonly")),
    true,
  );
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (endpoint: string, init: RequestInit) => {
    if (endpoint.endsWith("/profile")) return Response.json({ emailAddress: "owner@example.org" });
    assert.equal(endpoint, "https://oauth2.googleapis.com/token");
    const body = init.body as URLSearchParams;
    if (body.get("grant_type") === "refresh_token") {
      refreshes++;
      assert.equal(body.get("refresh_token"), "refresh-one");
      return Response.json({
        access_token: "access-two",
        expires_in: 3600,
        refresh_token: "refresh-two",
      });
    }
    return Response.json({
      access_token: "access-one",
      refresh_token: "refresh-one",
      expires_in: 3600,
    });
  });
  await g.callback(state, "code");
  await assert.rejects(g.callback(state, "code"), /expired/);
  const stored = await db.get("owner", "credentials", "google");
  assert.doesNotMatch(JSON.stringify(stored), /refresh-one|access-one|owner@/);
  const fresh = new GoogleAuth(db, config, () => Date.now() + 7200000);
  assert.deepEqual(await Promise.all([fresh.accessToken("owner"), fresh.accessToken("owner")]), [
    "access-two",
    "access-two",
  ]);
  assert.equal(refreshes, 1);
  assert.equal((await g.tokens("owner"))?.refreshToken, "refresh-two");
  assert.equal(await g.tokens("other"), null);
});
const event = eventDraftSchema.parse({
  title: "Review",
  start: "2026-12-20T09:00:00+08:00",
  end: "2026-12-20T10:00:00+08:00",
  timeZone: "Asia/Shanghai",
});
test("fact changes during credential lookup stop Calendar before any POST", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  let writes = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async (owner, _input, _id, _version, beforeWrite) => {
      const client = new GoogleClient({
        beforeWrite,
        getAccessToken: async () => {
          await remember(db, owner, { expected: 0, key: "会议", value: "取消" });
          return "fake";
        },
        fetch: async () => {
          writes++;
          return new Response(null, { status: 503 });
        },
      });
      await client.createEvent(event);
      return "sent";
    },
  });
  const p = await actions.propose("a", { kind: "calendar.create", data: event });
  const result = await actions.decide("a", p.id, p.hash, "approve");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /个人状态/);
  assert.equal(writes, 0);
});
test("uncertain Google write is not retried", async () => {
  let calls = 0;
  const client = new GoogleClient({
    getAccessToken: async () => "fake",
    fetch: async () => {
      calls++;
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(client.createEvent(event), OutcomeUnknownError);
  assert.equal(calls, 1);
});

import { calendarPolicy } from "../apps/server/src/calendar-policy.ts";
import { snapshot } from "../apps/server/src/personal.ts";

test("fixed meeting wins over a conflicting reschedule hint even with a forged delete title", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  await remember(db, "test", { expected: 0, key: "固定会议", value: "项目   周会；#review" });
  await remember(db, "test", { expected: 1, key: "可改期会议", value: "项目 周会；例行同步" });
  const facts = (await snapshot(db, "test")).facts;
  assert.equal(calendarPolicy(facts, { id: "x", title: "项目 周会" })?.decision, "keep");
  assert.equal(calendarPolicy(facts, { id: "review", title: "变更后" })?.decision, "keep");
  assert.equal(
    calendarPolicy(facts, { id: "x", title: "例行同步" })?.decision,
    "suggest_reschedule",
  );
  assert.equal(calendarPolicy(facts, { id: "x", title: "其他例行同步" }), undefined);
  let writes = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      writes++;
      return "ok";
    },
  });
  await db.put("test", "events", { id: "x", title: "项目 周会" });
  const p = await actions.propose("test", {
    kind: "calendar.delete",
    data: { calendarId: "primary", eventId: "x", title: "例行同步" },
  });
  assert.equal((await actions.decide("test", p.id, p.hash, "approve")).status, "failed");
  assert.equal(writes, 0);
});
