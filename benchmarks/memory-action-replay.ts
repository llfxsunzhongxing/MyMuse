// Application-level synthetic replay. No network or delivery provider.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import {
  remember,
  personalProjection,
  monthlyReview,
  snapshot,
} from "../apps/server/src/personal.ts";
import { processOutbox, reconcileProjection } from "../apps/server/src/memory-projection.ts";

assert(process.env.MYMUSE_EMBEDDED_DB === "true" && !process.env.MYMUSE_RETRIEVAL_BACKEND);
const root = await mkdtemp(join(tmpdir(), "mymuse-behavior-"));
const dir = join(root, "db"),
  owner = "sim-owner",
  task = "delegated",
  agent = "default";
let db = await createStore({ dataDir: dir });
const writes = new Map<string, string>();
let current = "initial@example.invalid",
  revision = 0;
let race: (() => Promise<void>) | undefined;
function service() {
  return new ActionService(db, {
    connected: async () => true,
    execute: async (_owner, input, _connection, _version, guard) => {
      const inject = race;
      race = undefined;
      await inject?.();
      assert(guard);
      await guard();
      assert(input.kind === "email.send");
      assert.deepEqual(input.data.to, [current]);
      assert(!writes.has(input.data.subject), "duplicate receipt");
      writes.set(input.data.subject, current);
      return "synthetic receipt";
    },
  });
}
const day = (n: number) => new Date(Date.UTC(2025, 0, n, 5)).toISOString();
const draft = (to: string, n: number) => ({
  kind: "email.send",
  data: { to: [to], subject: "report-" + n, body: "模拟月报" },
});
const start = performance.now();
let rejected = 0,
  reopened = 0,
  checked = 0;
async function replace(n: number) {
  current = "group" + n + "@example.invalid";
  await remember(db, owner, {
    key: "项目邮箱",
    value: current,
    from: day(n - 2),
    expected: revision,
  });
  revision++;
}
try {
  await db.put(owner, "tasks", { id: task, agentId: agent, status: "running" });
  await remember(db, owner, {
    key: "项目邮箱",
    value: current,
    from: day(1),
    expected: revision++,
  });
  await remember(db, owner, {
    key: "长期承诺",
    layer: "goal",
    value: "提交月报",
    nextStep: "整理凭证",
    from: day(1),
    due: day(5),
    expected: revision++,
  });
  for (let n = 1; n <= 100; n++) {
    let actions = service();
    if (n % 10 === 0) {
      const old = current;
      const proposal = await actions.propose(owner, draft(old, n), undefined, task);
      if (n % 20 === 0) race = () => replace(n);
      else await replace(n);
      const result = await actions.decide(owner, proposal.id, proposal.hash, "approve");
      assert.equal(result.status, "failed");
      assert.match(result.error ?? "", /个人状态已变化/);
      assert(!race);
      assert(!writes.has("report-" + n));
      await assert.rejects(actions.propose(owner, draft(old, n), undefined, task), /失效地址/);
      rejected++;
    }
    await remember(db, owner, {
      key: "交通发票:" + n,
      value: day(n).slice(0, 10) + " 10 未提交",
      from: day(n),
      expected: revision++,
    });
    const state = await snapshot(db, owner, agent, day(n));
    const monthly = monthlyReview(state);
    let expected = 0;
    for (let i = 1; i <= n; i++) if (day(i).slice(0, 7) < monthly.month) expected++;
    assert.equal(
      monthly.carry.reduce((sum, m) => sum + m.unsubmitted.length, 0),
      expected,
    );
    if (n >= 32) assert(monthly.carry.some((m) => m.open.some((r) => r.key === "长期承诺")));
    const index = await processOutbox(db, owner, agent);
    assert.equal(index.failed, 0);
    const projected = await personalProjection(db, owner, agent);
    const context = await assembleRunContext({
      traceId: "sim-" + n,
      memories: projected.entries,
      isRetired: projected.isRetired,
      query: "项目邮箱",
      handoff: {
        lastProcessed: "复核",
        filesChanged: [],
        unfinished: [],
        openConclusions: [],
        updatedAt: day(n),
      },
    });
    const text = JSON.stringify(context);
    assert(text.includes(current), "missing current recipient at round " + n);
    for (const prior of new Set(writes.values()))
      if (prior !== current) assert(!text.includes(prior), "old recipient");
    const fresh = await actions.propose(owner, draft(current, n), "round-" + n, task);
    assert.equal(
      (await actions.decide(owner, fresh.id, fresh.hash, "approve")).status,
      "succeeded",
    );
    if ([30, 60, 90].includes(n)) {
      await db.close();
      db = await createStore({ dataDir: dir });
      actions = service();
      reopened++;
    }
    const replay = await actions.propose(owner, draft(current, n), "round-" + n, task);
    assert.equal(replay.id, fresh.id);
    assert.equal(
      (await actions.decide(owner, replay.id, replay.hash, "approve")).status,
      "succeeded",
    );
    assert.equal(writes.size, n);
    if ([1, 5, 10, 30, 60, 90, 100].includes(n)) {
      const audit = await reconcileProjection(db, owner, agent);
      assert(audit.ok, JSON.stringify(audit));
      checked++;
      console.log(
        JSON.stringify({ round: n, revision, reopened, rejected, receipts: writes.size, checked }),
      );
    }
  }
  console.log(
    JSON.stringify({
      rounds: 100,
      reopened,
      rejected,
      checked,
      receipts: writes.size,
      elapsedMs: Math.round(performance.now() - start),
    }),
  );
} finally {
  await db.close();
  await rm(root, { recursive: true, force: true });
}
