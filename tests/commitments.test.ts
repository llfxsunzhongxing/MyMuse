import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { repairReceipts, settleGoal } from "../apps/server/src/goal-receipts.ts";
import { coordinateBackgroundMemory, remember, snapshot } from "../apps/server/src/personal.ts";
import type { PlatformService } from "../apps/server/src/platform.ts";
import { extractSent, reviewSent } from "../apps/server/src/sent-insights.ts";
import type { WorkspaceService } from "../apps/server/src/workspace.ts";
import type { ActionProposal, Mail } from "../packages/domain/src/index.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const email = {
  kind: "email.send",
  data: {
    to: ["sam@example.com"],
    subject: "报告",
    body: "详见正文",
    cc: [],
    bcc: [],
    attachmentIds: [],
  },
};
const goal = { key: "报告", revision: 1 };
const plan = { expected: 0, key: goal.key, layer: "goal", value: "提交报告" } as const;
const receipt = "Gmail sent message · abcd1234";
async function setup(owner: string, execute: () => Promise<string>) {
  await remember(db, owner, plan);
  const service = new ActionService(db, { connected: async () => true, execute });
  const propose = () =>
    service.propose(owner, email, undefined, undefined, undefined, "default", undefined, goal);
  const approve = (a: ActionProposal) => service.decide(owner, a.id, a.hash, "approve");
  return { service, propose, approve };
}
test("competing approvals bind the same revision to at most one delivery", async () => {
  let calls = 0;
  const { service, propose, approve } = await setup("race", async () => {
    calls++;
    return receipt;
  });
  const a = await propose(),
    b = await propose();
  const other = await service.propose("race", email);
  assert.notEqual(a.hash, other.hash);
  await assert.rejects(
    service.propose("stranger", email, undefined, undefined, undefined, "default", undefined, goal),
  );
  const results = await Promise.allSettled([approve(a), approve(b)]);
  assert.equal(calls, 1);
  assert.equal(
    results.filter((r) => r.status === "fulfilled" && r.value.settlement === "completed").length,
    1,
  );
  assert.equal((await snapshot(db, "race")).facts[0].status, "done");
  await assert.rejects(propose());
});
test("denial, unlinked sends and unknown outcomes leave goal active, unknown blocks a duplicate", async () => {
  let count = 0;
  const { service, propose, approve } = await setup("unknown", async () => {
    if (++count === 1) return receipt;
    throw Object.assign(new Error("timeout"), { code: "outcome_unknown" });
  });
  const a = await propose();
  await service.decide("unknown", a.id, a.hash, "deny");
  await approve(await service.propose("unknown", email));
  const b = await propose();
  assert.equal((await approve(b)).status, "outcome_unknown");
  await assert.rejects(approve(await propose()), /核对回执/);
  assert.equal(count, 2);
  assert.equal((await snapshot(db, "unknown")).facts[0].status, "active");
});
test("a newer plan takes precedence over an in-flight receipt", async () => {
  const { propose, approve } = await setup("change", async () => {
    await remember(db, "change", { ...plan, expected: 1, value: "补充数据" });
    return receipt;
  });
  assert.equal((await approve(await propose())).settlement, "review");
  assert.equal((await snapshot(db, "change")).facts[0].value, "补充数据");
});
test("repair completes only a recorded receipt, replay cannot resend or duplicate completion", async () => {
  for (const [owner, result] of [
    ["repair", receipt],
    ["missing", "sent"],
  ]) {
    const { propose } = await setup(owner, async () => {
      throw Error("never execute");
    });
    const saved = { ...(await propose()), status: "succeeded", result };
    await db.put(owner, "actions", saved);
    await repairReceipts(db);
    await repairReceipts(db);
    assert.equal((await snapshot(db, owner)).revision, owner === "repair" ? 2 : 1);
    assert.equal(
      (await db.get<ActionProposal>(owner, "actions", saved.id))?.settlement,
      owner === "repair" ? "completed" : "review",
    );
  }
});
test("concurrent recorded receipts close distinct goals without replaying or dropping writes", async () => {
  const owner = "receipt-parallel";
  const service = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      throw Error("No connector calls");
    },
  });
  const records: ActionProposal[] = [];
  for (let i = 0; i < 8; i++) {
    const key = "报告" + i;
    const f = await remember(db, owner, { ...plan, key, expected: i });
    const pending = await service.propose(
      owner,
      email,
      undefined,
      undefined,
      undefined,
      "default",
      undefined,
      { key, revision: f.revision },
    );
    const saved: ActionProposal = { ...pending, status: "succeeded", result: receipt + i };
    records.push(saved);
    await db.put(owner, "actions", saved);
  }
  const settled = await Promise.allSettled(
    [...records, records[0], records[1]].map((a) => settleGoal(db, owner, a)),
  );
  assert.equal(settled.filter((row) => row.status === "rejected").length, 0);
  const state = await snapshot(db, owner);
  assert.equal(state.revision, 16);
  for (const entry of records) {
    const fact = state.facts.find((f) => f.key === entry.fulfillment?.key);
    assert.equal(fact?.status, "done");
    assert.equal(fact?.evidence, "action:" + entry.id);
    assert.equal(
      (await db.get<ActionProposal>(owner, "actions", entry.id))?.settlement,
      "completed",
    );
  }
  await assert.rejects(remember(db, owner, { ...plan, expected: 8 }), { status: 409 });
  await repairReceipts(db);
  assert.equal((await snapshot(db, owner)).revision, 16);
});
test("a message that was not persisted as sent cannot settle a goal", async () => {
  const owner = "receipt-not-saved";
  const { propose } = await setup(owner, async () => {
    throw Error("never send");
  });
  const pending = await propose();
  const unsaved: ActionProposal = { ...pending, status: "succeeded", result: receipt };
  await settleGoal(db, owner, unsaved);
  assert.equal((await snapshot(db, owner)).revision, 1);
  assert.equal(
    (await db.get<ActionProposal>(owner, "actions", pending.id))?.status,
    "awaiting_review",
  );
  await db.put(owner, "actions", unsaved);
  await settleGoal(db, owner, { ...unsaved, hash: "stale" });
  assert.equal((await snapshot(db, owner)).revision, 1);
  await repairReceipts(db);
  assert.equal((await snapshot(db, owner)).revision, 2);
});
test("a receipt racing another writer refreshes only local evidence and respects the new goal", async () => {
  for (const changed of [false, true]) {
    const owner = "racing-projection-" + changed;
    const { propose } = await setup(owner, async () => {
      throw Error("never send");
    });
    const record: ActionProposal = { ...(await propose()), status: "succeeded", result: receipt };
    await db.put(owner, "actions", record);
    const connection = Object.create(db) as Store;
    let writes = 0;
    connection.transaction = async <T>(fn: (tx: Store) => Promise<T>) => {
      if (!writes++) {
        await remember(db, owner, {
          ...plan,
          key: changed ? plan.key : "无关跟进",
          expected: 1,
          value: "新要求",
        });
      }
      return db.transaction(fn);
    };
    assert.equal(await settleGoal(connection, owner, record), changed ? "review" : "completed");
    const state = await snapshot(db, owner);
    assert.equal(state.revision, changed ? 2 : 3);
    const target = state.facts.find((f) => f.key === plan.key);
    assert.equal(target?.status, changed ? "active" : "done");
    assert.equal(target?.value, changed ? "新要求" : plan.value);
  }
});
test("a busy owner does not prevent the rest of the receipt batch from settling", async () => {
  const owners = ["receipt-busy", "receipt-fine"];
  for (const owner of owners) {
    const { propose } = await setup(owner, async () => {
      throw Error("never send");
    });
    await db.put(owner, "actions", { ...(await propose()), status: "succeeded", result: receipt });
  }
  const busy = Object.create(db) as Store;
  busy.get = async <T>(o: string, k: string, id: string) => {
    if (o === owners[0]) throw Error("busy scope");
    return db.get<T>(o, k, id);
  };
  await assert.rejects(repairReceipts(busy), /busy scope/);
  assert.equal((await snapshot(db, owners[0])).revision, 1);
  assert.equal((await snapshot(db, owners[1])).revision, 2);
  await repairReceipts(db);
  for (const owner of owners) assert.equal((await snapshot(db, owner)).revision, 2);
});

// PGlite runs these SQL statements on one connection. Force the same
// transaction path here; the four-process probe exercises the real lock.
function transactionFixture() {
  return Object.create(db, { isPostgres: { value: true } }) as Store;
}

test("the action row, fact and pending work commit together even on receipt repair", async () => {
  const owner = "receipt-atomic";
  const { propose } = await setup(owner, async () => {
    throw Error("No connector calls");
  });
  const record: ActionProposal = { ...(await propose()), status: "succeeded", result: receipt };
  await db.put(owner, "actions", record);
  const local = transactionFixture();
  await db.query(`CREATE FUNCTION fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.owner='receipt-atomic' AND NEW.kind='actions' AND NEW.data ? 'settlement'
      THEN RAISE EXCEPTION 'receipt update interrupted'; END IF; RETURN NEW; END $$`);
  await db.query(
    "CREATE TRIGGER reject_receipt BEFORE UPDATE ON records FOR EACH ROW EXECUTE FUNCTION fail_receipt()",
  );
  try {
    await assert.rejects(settleGoal(local, owner, record), /receipt update interrupted/);
    assert.equal((await snapshot(db, owner)).revision, 1);
    const pending = await db.query("SELECT revision FROM memory_outbox WHERE owner=$1", [owner]);
    assert.deepEqual(pending.rows, [{ revision: 1 }]);
    assert.equal(
      (await db.get<ActionProposal>(owner, "actions", record.id))?.settlement,
      undefined,
    );
  } finally {
    await db.query("DROP TRIGGER reject_receipt ON records");
  }
  assert.equal(await settleGoal(local, owner, record), "completed");
  assert.equal(await settleGoal(local, owner, record), "completed");
  const state = await snapshot(db, owner);
  assert.equal(state.revision, 2);
  assert.equal(state.facts[0].status, "done");
  const current = await db.query("SELECT revision,status FROM memory_projection WHERE owner=$1", [
    owner,
  ]);
  assert.deepEqual(current.rows, [{ revision: 2, status: "done" }]);
});

test("a background transaction never rewrites caller versions or changes scope", async () => {
  const local = transactionFixture(),
    owner = "bounded-receipt";
  await remember(local, owner, plan);
  for (const opts of [
    { expected: 0, agentId: "default" },
    { expected: 0, agentId: "other" },
  ]) {
    await assert.rejects(
      coordinateBackgroundMemory(local, owner, "default", (_tx, append) =>
        append({ ...plan, ...opts }),
      ),
      { status: 409 },
    );
  }
  assert.equal((await snapshot(local, owner)).revision, 1);
  assert.equal((await snapshot(local, owner, "other")).revision, 0);
});

const account = "me@example.com";
function sent(i: number, body: string): Mail {
  return {
    id: "m" + i,
    threadId: "t" + i,
    sender: "me",
    from: account,
    to: [],
    subject: "",
    body,
    date: new Date(Date.now() - 86400000 * i).toISOString(),
    unread: false,
    label: "Sent",
    attachments: [],
  };
}
test("only recent first-person statements and repeated independent preferences qualify", () => {
  const a = sent(1, "我不会提交报告。我会发送文档。我习惯上午开会。\n> I will send it.");
  const b = sent(2, "我习惯上午开会。\nOn Monday wrote:\nI will send it.");
  const mail = [
    a,
    a,
    b,
    sent(95, "我会提交论文。"),
    { ...sent(3, "I will deliver tomorrow."), from: "other@example.com" },
  ];
  assert.deepEqual(
    extractSent(mail, account).map((d) => d.layer),
    ["goal", "profile"],
  );
  assert.equal(extractSent([a, { ...b, threadId: a.threadId }], account).length, 1);
  assert.equal(extractSent([a, { ...b, date: a.date }], account).length, 1);
});
test("review is read-only and withdrawn versions cannot be reimported", async () => {
  const ws = {
    connection: async () => ({ id: "sample", account }),
    sentForReview: async () => [sent(1, "我会提交报告。")],
  } as unknown as WorkspaceService;
  const platform = {
    autonomy: async () => ({}),
    inspectContent: async () => ({ contaminated: false }),
  } as unknown as PlatformService;
  const review = () => reviewSent(db, ws, platform, "retired", "trace");
  const {
    candidates: [item],
  } = await review();
  assert.equal((await snapshot(db, "retired")).revision, 0);
  const data = { key: item.key, layer: item.layer, value: item.value };
  await remember(db, "retired", { expected: 0, ...data });
  await remember(db, "retired", { expected: 1, ...data, status: "retracted" });
  assert.equal((await review()).candidates.length, 0);
  await assert.rejects(
    reviewSent(
      db,
      ws,
      {
        ...platform,
        inspectContent: async () => ({ contaminated: true }),
      } as unknown as PlatformService,
      "retired",
      "trace",
    ),
    /可疑/,
  );
});

import { GoogleClient } from "../packages/integrations/src/google.ts";

test("sent review uses Gmail reads only and drops drafts and trash even with SENT", async () => {
  let requests = 0;
  const client = new GoogleClient({
    getAccessToken: async () => "mock",
    fetch: async (url, init) => {
      assert.equal(init?.method ?? "GET", "GET");
      const u = new URL(String(url));
      requests++;
      if (u.pathname.endsWith("/messages")) {
        assert.equal(u.searchParams.get("labelIds"), "SENT");
        assert.equal(u.searchParams.get("q"), "newer_than:90d");
        return Response.json({ messages: ["a", "b", "c"].map((id) => ({ id })) });
      }
      const id = u.pathname.split("/").pop();
      return Response.json({
        id,
        threadId: "th",
        labelIds: id === "a" ? ["SENT"] : ["SENT", id === "b" ? "DRAFT" : "TRASH"],
        internalDate: String(Date.now()),
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "From", value: "Me <me@example.com>" }],
          body: { data: Buffer.from("I will send the budget.").toString("base64url") },
        },
      });
    },
  });
  const mail = await client.sentForReview();
  assert.equal(requests, 4);
  assert.equal(mail.length, 1);
  assert.equal(extractSent(mail, account)[0].layer, "goal");
});
test("review stops before reading bodies when the shared deadline expires", async () => {
  const abort = new AbortController();
  let requests = 0;
  const client = new GoogleClient({
    getAccessToken: async () => "mock",
    fetch: async () => {
      requests++;
      abort.abort();
      return Response.json({ messages: [{ id: "unread" }] });
    },
  });
  await assert.rejects(client.sentForReview(abort.signal), { name: "AbortError" });
  assert.equal(requests, 1);
});
test("an expired or future commitment stays excluded from subsequent reviews", async () => {
  const ws = {
    connection: async () => ({ id: "sample", account }),
    sentForReview: async () => [sent(1, "我会提交报告。")],
  } as unknown as WorkspaceService;
  const platform = {
    autonomy: async () => ({}),
    inspectContent: async () => ({ contaminated: false }),
  } as unknown as PlatformService;
  for (const delta of [-3, 2]) {
    const owner = "period" + delta;
    const review = () => reviewSent(db, ws, platform, owner, "trace");
    const {
      candidates: [item],
    } = await review();
    await remember(db, owner, {
      expected: 0,
      key: item.key,
      value: item.value,
      layer: item.layer,
      from: new Date(Date.now() + delta * 86400000).toISOString(),
      until: new Date(Date.now() + (delta + 1) * 86400000).toISOString(),
    });
    assert.equal((await snapshot(db, owner)).facts.length, 0);
    assert.equal((await review()).candidates.length, 0);
  }
});

import { commitment } from "../apps/server/src/commitment.ts";
import { today } from "../apps/server/src/engine/goal-review.ts";
import type { AgentService } from "../apps/server/src/engine/service.ts";
import { followGoals, visibleNotifications } from "../apps/server/src/followup.ts";
import { erase, previewErase } from "../apps/server/src/forget.ts";

test("offline erase removes dependent histories and receipts without recycling versions", async () => {
  const owner = "erase";
  for (const agentId of ["default", "other"])
    await remember(db, owner, { key: "出行", value: "公交", expected: 0, agentId });
  await remember(db, owner, { key: "出行", value: "步行", expected: 1 });
  await remember(db, owner, { key: "线路", value: "小路", depends: ["出行"], expected: 2 });
  const plan = await previewErase(db, owner, "default", "出行");
  await remember(db, owner, { key: "计划", value: "步行", depends: ["线路"], expected: 3 });
  await assert.rejects(erase(db, owner, "default", "出行", plan.version));
  const final = await previewErase(db, owner, "default", "出行");
  await db.put(owner, "notifications", { id: "old", topic: "线路" });
  assert.equal((await erase(db, owner, "default", "出行", final.version)).removed, 4);
  assert.equal((await db.list(owner, "notifications")).length, 0);
  assert.equal((await snapshot(db, owner)).revision, 5);
  assert.equal((await snapshot(db, owner)).facts.length, 0);
  assert.equal((await snapshot(db, owner, "other")).facts.length, 1);
  assert.equal((await remember(db, owner, { key: "新", value: "保留", expected: 5 })).revision, 6);
});
test("sent promise rechecks calendar, reminds once, closes on explicit feedback", async () => {
  const owner = "promise";
  let events: unknown[] = [];
  const workspace = {
    connection: async () => ({ id: "sample", account }),
    sentForReview: async () => [sent(1, "我会提交报告。")],
    eventsPage: async () => ({ events }),
  } as unknown as WorkspaceService;
  const platform = {
    autonomy: async () => ({}),
    inspectContent: async () => ({ contaminated: false }),
  } as unknown as PlatformService;
  const agent = { db, workspace, platform, config: { mode: "sample" } } as unknown as AgentService;
  const {
    candidates: [{ key }],
  } = await reviewSent(db, workspace, platform, owner, "trace");
  const request = { key, action: "plan", through: today(Date.now() + 10 * 86400000) };
  const first = await commitment(agent, owner, request);
  assert.ok(first.slot);
  events = [{ ...first.slot, allDay: false }];
  await assert.rejects(commitment(agent, owner, { ...request, confirm: first.version }), /变化/);
  const next = await commitment(agent, owner, request);
  assert.ok(next.slot && next.slot.start >= first.slot.end);
  const saved = await commitment(agent, owner, { ...request, confirm: next.version });
  const now = Date.parse(next.slot.start);
  await followGoals(db, now);
  await followGoals(db, now);
  assert.equal((await visibleNotifications(db, owner, now)).length, 1);
  await commitment(agent, owner, { key, action: "done", revision: saved.revision, confirm: true });
  await followGoals(db, now + 86400000);
  assert.equal((await visibleNotifications(db, owner, now + 86400000)).length, 0);
  const removal = await previewErase(db, owner, "default", key);
  await erase(db, owner, "default", key, removal.version);
  assert.equal((await reviewSent(db, workspace, platform, owner, "trace")).candidates.length, 0);
});
test("manual promise needs no mail, binds confirmation to content and rejects duplicate submission", async () => {
  const owner = "manual-empty";
  const workspace = {
    connection: async () => ({ id: "calendar", account }),
    sentForReview: async () => {
      throw Error("unexpected mail access");
    },
    eventsPage: async () => ({ events: [] }),
  } as unknown as WorkspaceService;
  const agent = {
    db,
    workspace,
    platform: { autonomy: async () => ({}) },
    config: { mode: "live" },
  } as unknown as AgentService;
  const plan = {
    action: "manual",
    requestId: crypto.randomUUID(),
    value: "整理清单",
    through: today(Date.now() + 14 * 86400000),
  };
  const preview = await commitment(agent, owner, plan);
  assert.ok(preview.version);
  assert.equal((await snapshot(db, owner)).revision, 0);
  const confirmed = { ...plan, confirm: preview.version };
  await assert.rejects(commitment(agent, owner, { ...confirmed, value: "另一件事" }), /变化/);
  const result = await commitment(agent, owner, confirmed);
  assert.ok(result.slot && result.revision);
  await assert.rejects(commitment(agent, owner, confirmed), /变化/);
  const now = Date.parse(result.slot.start);
  const notices = async () => db.list<{ topic: string }>(owner, "notifications");
  await followGoals(db, now - 1);
  assert.equal((await notices()).length, 0);
  await followGoals(db, now);
  await followGoals(db, now);
  const visible = await visibleNotifications(db, owner, now);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].title, "跟进个人承诺");
  const feedback = {
    action: "done",
    key: result.slot.id,
    revision: result.revision,
    confirm: true,
  };
  const responses = await Promise.all([
    commitment(agent, owner, feedback),
    commitment(agent, owner, feedback),
  ]);
  assert.equal(responses.filter((r) => r.replayed).length, 1);
  assert.equal(responses[0].revision, responses[1].revision);
  assert.equal((await commitment(agent, owner, feedback)).replayed, true);
  const completed = await snapshot(db, owner);
  assert.equal(completed.revision, result.revision + 1);
  assert.equal(completed.facts[0].status, "done");
  for (const days of [1, 3, 7]) {
    await followGoals(db, now + days * 86400000);
    assert.equal((await visibleNotifications(db, owner, now + days * 86400000)).length, 0);
    assert.equal((await notices()).length, 1);
  }
  await remember(db, owner, {
    expected: completed.revision,
    key: feedback.key,
    layer: "goal",
    value: "再次整理",
  });
  await assert.rejects(commitment(agent, owner, feedback), /变化/);
  assert.equal((await snapshot(db, owner)).facts[0].status, "active");
});
