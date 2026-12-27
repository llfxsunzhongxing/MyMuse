import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readApiPayload } from "../apps/mobile/src/api-response.ts";
import {
  confirmedFeedback,
  type Feedback,
  FeedbackQueue,
} from "../apps/mobile/src/feedback-queue.ts";
import { notificationInbox } from "../apps/mobile/src/notification-inbox.ts";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import { followGoals } from "../apps/server/src/followup.ts";
import { deliverPush, pushSettings } from "../apps/server/src/push.ts";

test("USB disconnect, cold click, revoked session, lost completion ACK and replan use one version-pinned feedback stream", async (t) => {
  const db = await createStore();
  const key = randomBytes(32).toString("base64");
  const previous = process.env.MYMUSE_PUSH;
  const dataDir = await mkdtemp(join(tmpdir(), "muse-disconnect-"));
  const { app, agent } = await createApp(db, {
    mode: "sample",
    host: "127.0.0.1",
    port: 0,
    publicUrl: "http://127.0.0.1",
    allowedOrigins: [],
    googleRedirectUri: "http://127.0.0.1/api/google/callback",
    agentBackend: "sample",
    dataDir,
    computerEnabled: false,
    encryptionKey: key,
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.MYMUSE_PUSH;
    else process.env.MYMUSE_PUSH = previous;
    await agent.stop();
    await db.close();
  });
  process.env.MYMUSE_PUSH = "true";
  const login = async () =>
    readApiPayload<{ token: string; feedbackScope: string }>(
      await app.request("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
  const first = await login();
  let session = first;
  const call = async <T>(path: string, body?: unknown, method = body ? "POST" : "GET") =>
    readApiPayload<T>(
      await app.request("/api/" + path, {
        method,
        headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const schedule = async (body: object) => {
    const { version } = await call<{ version: string }>("personal/commitment", body);
    assert(version);
    return call<{ revision: number; key: string; slot: { start: string } }>("personal/commitment", {
      ...body,
      confirm: version,
    });
  };
  const through = today(Date.now() + 14 * 86400000);
  await call("personal/push", { action: "enable", token: "ExpoPushToken[synthetic-0000003]" });
  const task = await schedule({
    action: "manual",
    through,
    requestId: randomUUID(),
    value: "仅在内存中展示的任务",
  });
  const owner = "local-user";
  const due = Date.parse(task.slot.start);
  let count = 0;
  let data: { proof: string; id: string } | undefined;
  const transport: typeof fetch = async (url, init) => {
    if (String(url).endsWith("getReceipts"))
      return Response.json({ data: { mock: { status: "ok" } } });
    const packet = String(init?.body);
    assert(!packet.includes("仅在内存中展示的任务"));
    data = JSON.parse(packet)[0].data;
    count++;
    return Response.json({ data: [{ status: "ok", id: "mock" }] });
  };
  await followGoals(db, due);
  await Promise.all([deliverPush(db, key, due, transport), deliverPush(db, key, due, transport)]);
  assert.equal(count, 1);
  assert(data);
  const storage = new Map<string, string>();
  const store = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, s: string) => {
      storage.set(k, s);
    },
  };
  const q = new FeedbackQueue(first.feedbackScope, store);
  const response = { notification: { request: { identifier: "test-start", content: { data } } } };
  let cleared = 0;
  const inbox = notificationInbox({
    open: () => {},
    failed: assert.fail,
    save: async (tap) => q.enqueue(tap),
    latest: async () => response,
    clear: async () => {
      cleared++;
    },
  });
  await Promise.all([inbox.resume(), inbox.receive(response)]);
  inbox.stop();
  assert.equal(cleared, 1);
  const completion: Feedback = {
    action: "done",
    key: task.key,
    revision: task.revision,
    confirm: true,
  };
  q.enqueue(completion);
  q.enqueue(completion);
  assert.equal(q.snapshot().length, 2);
  const persisted = JSON.stringify([...storage]);
  for (const value of ["仅在内存中展示的任务", session.token, "ExpoPushToken"])
    assert(!persisted.includes(value));
  await q.flush(async () => {
    throw TypeError("network request failed");
  }, assert.fail);
  await call("session", undefined, "DELETE");
  const send = async (body: Feedback) => {
    const ack = await call<unknown>(
      body.action === "done" ? "personal/commitment" : "personal/push",
      body,
    );
    assert(confirmedFeedback(body, ack));
    return ack;
  };
  await q.flush(async (body) => {
    await send(body);
  }, assert.fail);
  assert.equal(q.snapshot().length, 2);
  session = await login();
  assert.notEqual(first.token, session.token);
  assert.equal(first.feedbackScope, session.feedbackScope);
  const restarted = new FeedbackQueue(session.feedbackScope, store);
  await restarted.flush(async (body) => {
    assert.equal(body.action, "done");
    await send(body);
    throw Error("response lost");
  }, assert.fail);
  assert.equal(restarted.snapshot().length, 2);
  const reports: string[] = [];
  const reconnect = () =>
    restarted.flush(
      async (body) => {
        const ack = await send(body);
        if (body.action === "done") assert.equal((ack as { replayed: boolean }).replayed, true);
      },
      (_, result) => reports.push(result),
    );
  await Promise.all([reconnect(), reconnect(), reconnect()]);
  assert.deepEqual(reports, ["saved", "saved"]);
  assert.equal((await pushSettings(db, owner, key)).opened, 1);
  assert.equal(new FeedbackQueue(session.feedbackScope, store).snapshot().length, 0);
  const used = await db.query(
    "select revision from personal_events where owner=$1 and fact_key=$2 and data->>'status'='done' and (data->>'completedFrom')::int=$3",
    [owner, task.key, task.revision],
  );
  assert.equal(used.rows.length, 1);
  await followGoals(db, due + 86400000);
  await deliverPush(db, key, due + 86400000, transport);
  assert.equal(count, 1);
  const second = await schedule({
    action: "manual",
    through,
    requestId: randomUUID(),
    value: "不可套用旧反馈的任务",
  });
  restarted.enqueue({ ...completion, key: second.key, revision: second.revision });
  const moved = await schedule({
    action: "reschedule",
    through,
    key: second.key,
    revision: second.revision,
  });
  await reconnect();
  assert.equal(reports.at(-1), "conflict");
  const view = await call<{ facts: { key: string; status: string; revision: number }[] }>(
    "personal/mobile",
  );
  assert(
    view.facts.some(
      (f) => f.key === moved.key && f.revision === moved.revision && f.status === "active",
    ),
  );
  assert.equal(restarted.snapshot().length, 0);
});
