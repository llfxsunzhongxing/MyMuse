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

test("a late response from a previous login cannot erase another queued task", async () => {
  const store = storage(),
    old = new FeedbackQueue(scope, store);
  old.enqueue(task);
  const second = { ...task, revision: 2 };
  let n = 0;
  await old.flush(
    async (body) => {
      if (n++ === 0) {
        assert.deepEqual(body, task);
        const fresh = new FeedbackQueue(scope, store);
        fresh.enqueue(second);
      } else throw new Error("offline again");
    },
    () => {},
  );
  assert.deepEqual(
    new FeedbackQueue(scope, store).snapshot().map((e) => e.body),
    [second],
  );
});
test("only validated fields reach secure storage and task completion precedes an older click", async () => {
  const store = storage(),
    q = new FeedbackQueue(scope, store);
  assert.throws(() => q.enqueue({ ...task, title: "privacy" } as Feedback));
  assert.throws(() => q.enqueue({ ...task, revision: -1 }));
  assert.throws(() => q.enqueue({ ...click, proof: "unverified" }));
  q.enqueue(click);
  q.enqueue(task);
  const sent: Feedback[] = [];
  await q.flush(
    async (b) => {
      sent.push(b);
    },
    () => {},
  );
  assert.deepEqual(sent, [task, click]);
  store.setItem(
    "mymuse.feedback." + scope,
    JSON.stringify([
      { at: 1, body: { action: "done", key: task.key, confirm: true, revision: null } },
    ]),
  );
  assert.throws(() => new FeedbackQueue(scope, store));
});
test("queue limits do not evict an earlier completion, and a reconnect resolves each item once", async () => {
  const store = storage(),
    q = new FeedbackQueue(scope, store);
  let pending = 0;
  for (let i = 1; i < 100; i++) {
    try {
      q.enqueue({ ...task, revision: i });
      pending++;
    } catch {
      break;
    }
  }
  assert.ok(pending >= 2 && pending < 99);
  let sent = 0;
  const flush = () =>
    q.flush(
      async () => {
        sent++;
      },
      () => {},
    );
  await Promise.all([flush(), flush(), flush()]);
  assert.equal(sent, pending);
  assert.equal(new FeedbackQueue(scope, store).snapshot().length, 0);
});
test("a proxy 404 is not proof the device tap or task was unknown", async () => {
  const q = new FeedbackQueue(scope, storage());
  q.enqueue(task);
  q.enqueue(click);
  for (const payload of [undefined, {}, { error: "proxy not found" }]) {
    await q.flush(async () => {
      throw Object.assign(Error(), { status: 404, payload });
    }, assert.fail);
    assert.equal(q.snapshot().length, 2);
  }
  const reports: string[] = [];
  await q.flush(
    async (b) => {
      if (b.action === "opened")
        throw Object.assign(Error(), { status: 404, payload: { error: "推送记录不存在" } });
    },
    (_, r) => reports.push(r),
  );
  assert.deepEqual(reports, ["saved", "conflict"]);
  assert.equal(q.snapshot().length, 0);
});
