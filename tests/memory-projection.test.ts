import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { erase, previewErase } from "../apps/server/src/forget.ts";
import {
  claimOutbox,
  completeOutbox,
  enqueueGenerationRebuild,
  indexState,
  processOutbox,
  projectionChunks,
  reconcileProjection,
  refreshDueProjections,
  validateGenerationSwitch,
} from "../apps/server/src/memory-projection.ts";
import { remember, snapshot } from "../apps/server/src/personal.ts";

test("a usable replacement still invalidates pinned children, and contact changes block indirect plans", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "contact-graph";
  let expected = 0;
  async function add(key: string, value: string, options: Record<string, unknown> = {}) {
    await remember(db, owner, { key, value, expected, ...options });
    expected++;
    const state = await snapshot(db, owner);
    const projected = await db.query<{ fact_key: string; revision: number; usable: boolean }>(
      "SELECT fact_key,revision,usable FROM memory_projection WHERE owner=$1 AND agent_id='default' ORDER BY revision",
      [owner],
    );
    assert.deepEqual(
      projected.rows,
      state.facts
        .map((f) => ({
          fact_key: f.key,
          revision: f.revision,
          usable: f.status === "active" && !f.blocked?.length,
        }))
        .sort((a, b) => a.revision - b.revision),
    );
  }
  await add("许可证", "有效");
  await add("证明", "待打印", { depends: ["许可证"] });
  await add("预约", "待办理", { depends: ["证明"] });
  await add("许可证", "异地换证");
  await add("通勤", "骑车");
  await add("医嘱", "腿受伤了", { suspends: ["通勤"] });
  await add("医嘱", "已恢复");
  await add("收货地址", "松林路十二号东门");
  await add("快递", "周六送去松林路十二号东门", { layer: "goal" });
  await add("签收", "通知签收", { depends: ["快递"] });
  await add("收货地址", "松林路十三号西门");
  await add("邮箱", "muse-old@example.org");
  await add("发件计划", "周日发资料", {
    layer: "conclusion",
    nextStep: "发送给 muse-old@example.org",
  });
  await add("邮箱", "muse-new@example.org");
  await add("收货地址", "松林路十二号东门");
});

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test("random mutations keep the incremental projection equal to the full snapshot", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const random = seeded(20261219);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const keys = [
    "住址",
    "家庭住址",
    "邮箱",
    "通勤",
    "计划",
    "路线",
    "腿伤",
    "结论",
    "临时",
    "报销额度",
  ];
  const addresses = ["海星路12号", "朝阳路35号", "湖滨路77号", "杏林路9号"];
  const emails = ["old+plan@example.com", "next@example.com", "lunar-mail@example.com"];
  const now = Date.now();
  const past = new Date(now - 86400000).toISOString();
  const future = new Date(now + 86400000).toISOString();
  let writes = 0;
  for (let step = 0; step < 70; step++) {
    const owner = pick(["proj-a", "proj-a", "proj-b"]);
    const agentId = pick(["default", "default", "other"]);
    const state = await snapshot(db, owner, agentId);
    const key = pick(keys);
    const value =
      key === "住址" || key === "家庭住址"
        ? pick(addresses)
        : key === "邮箱"
          ? pick(emails)
          : key === "腿伤"
            ? pick(["腿受伤了", "已经康复", "脚踝扭伤"])
            : pick(["骑车上班", "本周骑行", "额度 800 元", "待核对", "周末安排"]);
    const usable = state.facts.filter(
      (fact) => fact.key !== key && fact.status === "active" && !fact.blocked?.length,
    );
    const input: Record<string, unknown> = {
      agentId,
      key,
      value,
      expected: state.revision,
      source: "随机对账",
      layer: pick(["fact", "fact", "profile", "goal", "conclusion"]),
      status: pick(["active", "active", "active", "active", "retracted", "disputed", "done"]),
    };
    if (random() < 0.25) input.from = past;
    if (random() < 0.15) input.until = future;
    if (
      input.until &&
      input.from &&
      Date.parse(input.until as string) <= Date.parse(input.from as string)
    )
      delete input.until;
    if (key === "腿伤" && random() < 0.7 && usable.length) {
      input.suspends = [pick(usable).key];
    } else if (["计划", "路线", "结论"].includes(key) && random() < 0.6 && usable.length) {
      const dep = pick(usable);
      input.depends = [dep.key];
    }
    try {
      await remember(db, owner, input);
      writes++;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  assert.ok(writes > 40, "expected most synthetic writes to succeed");
  for (const owner of ["proj-a", "proj-b"]) {
    for (const agentId of ["default", "other"]) {
      const report = await reconcileProjection(db, owner, agentId);
      assert.equal(report.ok, true, JSON.stringify(report));
    }
  }
});

test("outbox processing is idempotent, reuses unchanged chunks and survives leases and failures", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "proj-outbox";
  const agentId = "default";
  await remember(db, owner, { key: "住址", value: "海星路12号", expected: 0 });
  const first = await processOutbox(db, owner, agentId);
  assert.equal(first.failed, 0);
  assert.ok(first.processed >= 1);
  assert.equal(first.watermark, 1);
  assert.equal((await indexState(db, owner, agentId))?.consumed_through_revision, 1);
  const chunksAfterFirst = await projectionChunks(db, owner, agentId);
  assert.ok(chunksAfterFirst.length > 0);
  const firstIndexId = chunksAfterFirst[0].index_id;
  const again = await processOutbox(db, owner, agentId);
  assert.equal(again.processed, 0);
  assert.equal(again.watermark, 1);

  await remember(db, owner, { key: "住址", value: "海星路12号", expected: 1 });
  const metadata = await processOutbox(db, owner, agentId);
  assert.equal(metadata.failed, 0);
  assert.equal(metadata.watermark, 2);
  const rows = await db.query<{ operation: string }>(
    "SELECT operation FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND revision=2",
    [owner, agentId],
  );
  assert.ok(rows.rows.some((row) => row.operation === "metadata"));
  const chunksAfterSecond = await projectionChunks(db, owner, agentId);
  assert.equal(chunksAfterSecond.length, chunksAfterFirst.length);
  assert.equal(
    chunksAfterSecond.every((chunk) => chunk.revision === 2 && chunk.index_id === firstIndexId),
    true,
  );

  await remember(db, owner, { key: "通勤", value: "骑车上班", expected: 2 });
  let failOnce = true;
  const failed = await processOutbox(db, owner, agentId, {
    onEvent: () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected consumer crash");
      }
    },
  });
  assert.equal(failed.failed, 1);
  assert.match(failed.lastError ?? "", /injected consumer crash/);
  assert.equal((await indexState(db, owner, agentId))?.consumed_through_revision, 2);
  await db.query(
    "UPDATE memory_outbox SET next_attempt_at=now() WHERE owner=$1 AND agent_id=$2 AND revision=3 AND processed_at IS NULL",
    [owner, agentId],
  );
  const retried = await processOutbox(db, owner, agentId);
  assert.equal(retried.failed, 0);
  assert.equal(retried.watermark, 3);

  await remember(db, owner, { key: "计划", value: "周末骑行", expected: 3 });
  const claimed = await claimOutbox(db, owner, agentId, { leaseMs: 1000 });
  assert.ok(claimed);
  await db.query(
    "UPDATE memory_outbox SET lease_until=now()-interval '1 second' WHERE event_id=$1",
    [claimed.event_id],
  );
  const reclaimed = await claimOutbox(db, owner, agentId, { leaseMs: 1000 });
  assert.ok(reclaimed);
  assert.equal(reclaimed.event_id, claimed.event_id);
  assert.notEqual(reclaimed.lease_token, claimed.lease_token);
  const stale = await completeOutbox(db, claimed);
  assert.equal(stale.completed, false);
  const completed = await completeOutbox(db, reclaimed);
  assert.equal(completed.completed, true);
  assert.equal(completed.watermark, 4);
});

test("validity boundaries refresh the projection without changing history", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "proj-boundary";
  const agentId = "default";
  const now = Date.now();
  const from = new Date(now - 3600000).toISOString();
  const until = new Date(now + 1800000).toISOString();
  await remember(db, owner, { key: "临时", value: "旧值", from, expected: 0 });
  await remember(db, owner, { key: "临时", value: "临时值", from, until, expected: 1 });
  const live = await reconcileProjection(db, owner, agentId);
  assert.equal(live.ok, true, JSON.stringify(live));
  const afterBoundary = new Date(Date.parse(until) + 1000).toISOString();
  const refreshed = await refreshDueProjections(db, owner, agentId, { at: afterBoundary });
  assert.ok(refreshed.refreshed >= 1);
  const report = await reconcileProjection(db, owner, agentId, { at: afterBoundary });
  assert.equal(report.ok, true, JSON.stringify(report));
  const rows = await db.query<{ fact_key: string; revision: number }>(
    "SELECT fact_key,revision FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND fact_key='临时'",
    [owner, agentId],
  );
  assert.equal(rows.rows[0].revision, 1);
});

test("physical forget clears chunks and rebuilds the projection", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "proj-forget";
  const agentId = "default";
  await remember(db, owner, { key: "旧地址", value: "海星路12号", expected: 0 });
  await remember(db, owner, {
    key: "计划",
    value: "寄往海星路12号",
    depends: ["旧地址"],
    expected: 1,
  });
  await processOutbox(db, owner, agentId);
  const plan = await previewErase(db, owner, agentId, "旧地址");
  await erase(db, owner, agentId, "旧地址", plan.version);
  const chunks = await db.query<{ fact_key: string }>(
    "SELECT fact_key FROM memory_chunks WHERE owner=$1 AND agent_id=$2",
    [owner, agentId],
  );
  assert.equal(
    chunks.rows.some((row) => row.fact_key === "旧地址"),
    false,
  );
  const report = await reconcileProjection(db, owner, agentId);
  assert.equal(report.ok, true, JSON.stringify(report));
});

test("model generations keep chunks isolated and require a validated switch", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "proj-generation";
  const agentId = "default";
  await remember(db, owner, { key: "住址", value: "海星路12号", expected: 0 });
  await remember(db, owner, { key: "计划", value: "周末骑行", expected: 1 });
  const first = await processOutbox(db, owner, agentId);
  assert.equal(first.failed, 0);
  assert.equal(first.watermark, 2);
  const gen1 = await projectionChunks(db, owner, agentId);
  assert.ok(gen1.length > 0);

  const next = { modelFingerprint: "bge-small-zh-v1.5-fp16-v2", generation: 2 };
  const before = await validateGenerationSwitch(db, owner, agentId, next);
  assert.equal(before.ok, false);
  assert.equal(before.expectedFacts, 2);
  assert.equal(before.missing.length, 2);

  const enqueued = await enqueueGenerationRebuild(db, owner, agentId, next);
  assert.equal(enqueued.enqueued, 2);
  const processed = await processOutbox(db, owner, agentId, { ...next, maxEvents: 10 });
  assert.equal(processed.failed, 0);
  const after = await validateGenerationSwitch(db, owner, agentId, next);
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.chunkedFacts, 2);

  const gen2 = await projectionChunks(db, owner, agentId, next);
  assert.ok(gen2.length > 0);
  const raw = await db.query<{ model_fingerprint: string; generation: string }>(
    "SELECT DISTINCT model_fingerprint,generation FROM memory_chunks WHERE owner=$1 AND agent_id=$2 ORDER BY generation",
    [owner, agentId],
  );
  assert.deepEqual(
    raw.rows.map((row) => `${row.model_fingerprint}:${row.generation}`),
    ["bge-small-zh-v1.5-quantized-256-v1:1", "bge-small-zh-v1.5-fp16-v2:2"],
  );
  // Default read path stays on generation 1 until the caller switches options.
  assert.deepEqual(await projectionChunks(db, owner, agentId), gen1);
  // New writes projected into generation 2 do not leak into generation 1.
  await remember(db, owner, { key: "计划", value: "周末爬山", expected: 2 });
  const mixed = await processOutbox(db, owner, agentId, { ...next, maxEvents: 10 });
  assert.equal(mixed.failed, 0);
  const gen2Updated = await projectionChunks(db, owner, agentId, next);
  assert.ok(gen2Updated.some((chunk) => chunk.revision === 3));
  const leaked = await db.query<{ count: string }>(
    "SELECT count(*) AS count FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND generation=1 AND revision=3",
    [owner, agentId],
  );
  assert.equal(Number(leaked.rows[0].count), 0);
});

test("a generation with one lost chunk fails even when all keys exist", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "partial-generation";
  await remember(db, owner, { key: "长文", value: "测试材料".repeat(100), expected: 0 });
  await processOutbox(db, owner, "default");
  assert.equal((await validateGenerationSwitch(db, owner, "default")).ok, true);
  await db.query("DELETE FROM memory_chunks WHERE owner=$1 AND chunk_no=1", [owner]);
  assert.deepEqual((await validateGenerationSwitch(db, owner, "default")).missing, ["长文"]);
});
