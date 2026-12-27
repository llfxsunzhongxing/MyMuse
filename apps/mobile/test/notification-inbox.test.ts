import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmedFeedback } from "../src/feedback-queue.ts";
import { notificationInbox } from "../src/notification-inbox.ts";

const tap = (id = "a".repeat(64), proof: string = crypto.randomUUID()) => ({
  notification: { request: { identifier: "shared-android-id", content: { data: { id, proof } } } },
});
test("a cold launch and the live response callback enqueue one click, and a new tap is never cleared by an older save", async () => {
  const first = tap(),
    second = tap("b".repeat(64));
  let last = first,
    clears = 0,
    opens = 0;
  const saved: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const inbox = notificationInbox({
    latest: async () => last,
    clear: async () => {
      clears++;
    },
    save: async (body) => {
      saved.push(body.id);
      await gate;
    },
    open: () => {
      opens++;
    },
    failed: assert.fail,
  });
  const a = inbox.resume();
  const b = inbox.receive(first);
  await Promise.resolve();
  last = second;
  release();
  await Promise.all([a, b]);
  assert.equal(clears, 0);
  assert.equal(opens, 1);
  await inbox.resume();
  assert.equal(opens, 2);
  assert.equal(clears, 1);
  assert.deepEqual(saved, ["a".repeat(64), "b".repeat(64)]);
  inbox.stop();
  await inbox.receive(tap("c".repeat(64)));
  await inbox.resume();
  assert.equal(opens, 2);
});
test("invalid clicks are ignored, a full queue preserves the last tap, and a cleanup failure cannot resend it", async () => {
  let saves = 0,
    clears = 0,
    errors = 0;
  const last = tap();
  const inbox = notificationInbox({
    latest: async () => last,
    clear: async () => {
      if (++clears === 1) throw Error("os busy");
    },
    save: async () => {
      if (++saves === 1) throw Error("full");
    },
    open: () => {},
    failed: () => {
      errors++;
    },
  });
  await inbox.receive(null);
  await inbox.receive(tap("invalid"));
  await inbox.receive(tap("a".repeat(64), "invalid"));
  assert.equal(saves, 0);
  await inbox.resume();
  assert.equal(clears, 0);
  assert.equal(errors, 1);
  await inbox.resume();
  await inbox.resume();
  assert.equal(saves, 2);
  assert.equal(clears, 2);
});
test("stopping a listener while fetching the last tap never clears the next login", async () => {
  let settle!: (r: ReturnType<typeof tap>) => void;
  const state = new Promise<ReturnType<typeof tap>>((r) => {
    settle = r;
  });
  const first = tap();
  let clears = 0;
  const inbox = notificationInbox({
    latest: () => state,
    clear: async () => {
      clears++;
    },
    save: async () => {},
    open: () => {},
    failed: assert.fail,
  });
  const r = inbox.receive(first);
  await Promise.resolve();
  inbox.stop();
  settle(first);
  await r;
  assert.equal(clears, 0);
});
test("a success status alone never acknowledges an unconfirmed completion or click", () => {
  const done = {
    action: "done",
    confirm: true,
    revision: 5,
    key: "承诺:" + "1".repeat(24),
  } as const;
  const opened = { action: "opened", ...tap().notification.request.content.data } as const;
  for (const value of [
    undefined,
    null,
    true,
    {},
    { done: true },
    { done: false, revision: 6 },
    { done: true, revision: 4 },
  ])
    assert.equal(confirmedFeedback(done, value), false);
  assert(confirmedFeedback(done, { done: true, revision: 6, replayed: true }));
  assert(confirmedFeedback(opened, { opened: 1 }));
  for (const value of [{ opened: -1 }, { opened: 0.2 }, { opened: "1" }, null])
    assert.equal(confirmedFeedback(opened, value), false);
});
