import assert from "node:assert/strict";
import { test } from "node:test";
import { type Completion, type Feedback, FeedbackQueue } from "../src/feedback-queue.ts";

const scope = "a".repeat(64);
const task: Completion = {
  action: "done",
  key: "承诺:" + "b".repeat(24),
  revision: 1,
  confirm: true,
};
const click: Feedback = { action: "opened", id: "c".repeat(64), proof: crypto.randomUUID() };
function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (s: string) => data.get(s) ?? null,
    setItem: (s: string, d: string) => {
      data.set(s, d);
    },
  };
}
test("offline confirmations survive relogin but cannot cross workspaces", async () => {
  const store = storage(),
    q = new FeedbackQueue(scope, store);
  q.enqueue(task);
  q.enqueue(task);
  q.enqueue(click);
  await q.flush(async () => {
    throw Error("offline");
  }, assert.fail);
  assert.equal(new FeedbackQueue("d".repeat(64), store).snapshot().length, 0);
  const restored = new FeedbackQueue(scope, store);
  const sent: Feedback[] = [];
  const run = () =>
    restored.flush(
      async (b) => {
        sent.push(b);
      },
      () => {},
    );
  await Promise.all([run(), run()]);
  assert.deepEqual(sent, [task, click]);
  assert.equal(new FeedbackQueue(scope, store).snapshot().length, 0);
});
test("stale version cannot target a new plan or discard a concurrent click", async () => {
  const q = new FeedbackQueue(scope, storage());
  q.enqueue(task);
  const results: string[] = [];
  await q.flush(
    async (b) => {
      if (b.action === "done") {
        assert.equal(b.revision, 1);
        q.enqueue(click);
        throw Object.assign(Error(), { status: 409 });
      }
    },
    (_, result) => results.push(result),
  );
  assert.deepEqual(results, ["conflict", "saved"]);
  assert.equal(q.snapshot().length, 0);
});
test("lost response and expired login keep the exact same completion for idempotent replay", async () => {
  const q = new FeedbackQueue(scope, storage());
  q.enqueue(task);
  for (const status of [undefined, 401, 429, 503]) {
    await q.flush(async () => {
      throw Object.assign(Error(), { status });
    }, assert.fail);
    assert.deepEqual(
      q.snapshot().map((e) => e.body),
      [task],
    );
  }
  await q.flush(
    async (body) => assert.deepEqual(body, task),
    () => {},
  );
  assert.equal(q.snapshot().length, 0);
});
test("storage failure never reports a queued completion; old feedback expires without sending", async () => {
  const store = storage();
  const q = new FeedbackQueue(scope, {
    ...store,
    setItem: () => {
      throw Error("full");
    },
  });
  assert.throws(() => q.enqueue(task));
  assert.equal(q.snapshot().length, 0);
  store.setItem("mymuse.feedback." + scope, JSON.stringify([{ body: task, at: 0 }]));
  const restored = new FeedbackQueue(scope, store);
  let sent = 0;
  await restored.flush(
    async () => {
      sent++;
    },
    (_, r) => assert.equal(r, "expired"),
  );
  assert.equal(sent, 0);
});
