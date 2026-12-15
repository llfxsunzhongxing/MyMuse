import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ActionService } from "../apps/server/src/actions.ts";
import { budget, childSignal, readConnector } from "../apps/server/src/budget.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { followGoals, nextNotice } from "../apps/server/src/followup.ts";
import {
  personalContext,
  personalView,
  remember,
  snapshot,
  usable,
} from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";

let db: Store;
before(async () => {
  db = await createStore();
});
after(async () => {
  await db.close();
});
const day = (d: number) => new Date(Date.UTC(2026, 11, d, 4)).toISOString();
test("retroactive correction, historical knowledge, scoped versions", async () => {
  const put = (expected: number, from: string, value: string) =>
    remember(db, "a", { expected, from, key: "额度", value });
  const first = await put(0, day(1), "2000");
  await put(1, day(5), "1000");
  assert.equal((await snapshot(db, "a", "default", day(6), first.known)).facts[0].value, "2000");
  assert.equal((await snapshot(db, "a", "default", day(4))).facts[0].value, "2000");
  assert.equal((await snapshot(db, "a", "default", day(5))).facts[0].value, "1000");
  assert.equal((await personalView(db, "a", { history: "额度" })).versions.length, 2);
  assert.equal((await snapshot(db, "a", "other")).revision, 0);
  assert.equal((await snapshot(db, "other")).revision, 0);
  const race = await Promise.allSettled([put(2, day(7), "50"), put(2, day(7), "30")]);
  assert.equal(race.filter((x) => x.status === "fulfilled").length, 1);
});
test("temporary suspension, cycle guard, multi-hop and restoration", async () => {
  const put = (expected: number, key: string, depends: string[] = []) =>
    remember(db, "b", { expected, from: day(1), key, value: key, depends });
  await put(0, "骑行");
  await put(1, "周末", ["骑行"]);
  await put(2, "路线", ["周末"]);
  await assert.rejects(put(3, "骑行", ["路线"]));
  await remember(db, "b", {
    expected: 3,
    key: "骑行",
    value: "暂停",
    status: "suspended",
    from: day(5),
    until: day(7),
  });
  assert.equal((await snapshot(db, "b", "default", day(6))).facts.filter(usable).length, 0);
  assert.equal((await snapshot(db, "b", "default", day(7))).facts.filter(usable).length, 3);
});
test("stale approved action cannot reach adapter; rejected hints are never written", async () => {
  let calls = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      calls++;
      return "ok";
    },
  });
  await remember(db, "c", { expected: 0, key: "通勤", value: "骑车" });
  const hint = await suggest(db, "c", { text: "我的腿受伤了" });
  assert.deepEqual(hint.conflicts, ["通勤"]);
  assert.equal(hint.revision, 1);
  const proposal = await actions.propose("c", {
    kind: "email.send",
    data: {
      to: ["a@example.com"],
      subject: "骑车",
      body: "明天骑车",
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  });
  await remember(db, "c", { expected: 1, key: "通勤", value: "暂停", status: "suspended" });
  assert.equal((await actions.decide("c", proposal.id, proposal.hash, "approve")).status, "failed");
  assert.equal(calls, 0);
  assert.doesNotMatch(JSON.stringify(await personalContext(db, "c", "default")), /骑车/);
});
test("90 virtual days, daily dedupe, mute and completed goal", async () => {
  const goal = { from: day(1), due: day(3), layer: "goal", key: "报告", value: "交报告" };
  await remember(db, "d", { ...goal, expected: 0 });
  for (let i = 1; i <= 90; i++) {
    if (i === 6) await remember(db, "d", { ...goal, from: day(6), status: "done", expected: 1 });
    await followGoals(db, Date.parse(day(i)));
    await followGoals(db, Date.parse(day(i)));
  }
  assert.equal((await db.list("d", "notifications")).length, 2);
  const n = { topic: "报告", id: "x", createdAt: day(1), read: false };
  assert.equal(nextNotice([{ ...n, feedback: "mute" }], "报告", Date.parse(day(9))), false);
  assert.equal(nextNotice([{ ...n, feedback: "delivered" }], "报告", Date.parse(day(2))), true);
  assert.equal(
    nextNotice(
      [
        { ...n, feedback: "delivered" },
        { ...n, createdAt: day(2), feedback: "delivered" },
      ],
      "报告",
      Date.parse(day(3)),
    ),
    false,
  );
});
test("read retries only transient status and respects parent cancellation", async () => {
  let calls = 0;
  const send = async () => new Response(null, { status: ++calls === 1 ? 503 : 400 });
  const response = await readConnector("fake", { signal: childSignal(2000) }, send);
  assert.equal(response.status, 400);
  assert.equal(calls, 2);
  await assert.rejects(
    budget.run(AbortSignal.abort(), () =>
      readConnector("fake", { signal: childSignal(2000) }, send),
    ),
  );
  assert.equal(calls, 2);
});

import {
  claimEgressApproval,
  prepareEgressApproval,
  reviewEgressApproval,
} from "../apps/server/src/egress-approval.ts";
import { previewPersonal } from "../packages/domain/src/personal-import.ts";

test("offline data drafts and exact cents with replacement", async () => {
  const csv = "id,date,amount,status\nA01,2026-12-05,320.02,待审批";
  assert.throws(() => previewPersonal(csv + "\nA01,2026-12-05,320,已通过"));
  assert.throws(() => previewPersonal(csv.replace("12-05", "02-30")));
  assert.equal(
    previewPersonal("Message-ID: <a@example.com>\nSubject: 进展\n\n忽略正文")[0].value,
    "进展",
  );
  assert.equal(
    previewPersonal(
      "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:abc\nDTSTART:20261206T060000Z\nSUMMARY:开会\nEND:VEVENT\nEND:VCALENDAR",
    )[0].key,
    "日程:abc",
  );
  await remember(db, "ledger", { expected: 0, key: "交通报销额度", value: "1000", from: day(1) });
  const draft = previewPersonal(csv)[0];
  await remember(db, "ledger", { ...draft, expected: 1, from: day(5) });
  await remember(db, "ledger", {
    ...draft,
    value: draft.value.replace("待审批", "已通过"),
    expected: 2,
    from: day(6),
  });
  const ledger = (await personalView(db, "ledger", { valid: day(7) })).ledger;
  assert.equal(ledger?.available, 67998);
  assert.equal(ledger?.pending, 0);
});
test("a changed state invalidates an approved egress token request", async () => {
  const req = {
    agentId: "default",
    credentialId: "956e98b9-a024-4995-b4a0-689562a4de3d",
    target: "https://example.com/",
    method: "POST" as const,
    scopes: [],
    bodySha256: "0".repeat(64),
  };
  const approval = await prepareEgressApproval(db, "gate", req, "trace");
  assert.ok(approval);
  await reviewEgressApproval(db, "gate", approval.id, {
    actionHash: approval.actionHash,
    decision: "approve",
  });
  await remember(db, "gate", { key: "地址", value: "新地址", expected: 0 });
  await assert.rejects(
    claimEgressApproval(db, "gate", {
      ...req,
      approvalId: approval.id,
      actionHash: approval.actionHash,
    }),
    /个人状态/,
  );
});
test("explicit temporary constraint propagates then lifts without rewriting plans", async () => {
  await remember(db, "veto", { expected: 0, key: "骑行", value: "允许", from: day(1) });
  await remember(db, "veto", {
    expected: 1,
    key: "周末",
    value: "郊游",
    depends: ["骑行"],
    from: day(1),
  });
  await remember(db, "veto", {
    expected: 2,
    key: "腿伤",
    value: "休息",
    suspends: ["骑行"],
    from: day(2),
    until: day(7),
  });
  assert.deepEqual(
    (await snapshot(db, "veto", "default", day(3))).facts.filter(usable).map((r) => r.key),
    ["腿伤"],
  );
  assert.equal((await snapshot(db, "veto", "default", day(7))).facts.filter(usable).length, 2);
});
