import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { verifyJudgment } from "../apps/server/src/memory-judge.ts";
import {
  personalContext,
  personalView,
  remember,
  reviewMemory,
  usable,
} from "../apps/server/src/personal.ts";

test("uncertain can carry a verified pair, never a partial or forged quote", () => {
  for (const [observation, prior] of [
    ["我可能会调整周三的工作时间", "每周三晚八点去游泳"],
    ["我下个月能不能去北京还没确定", "下个月在北京线下参会"],
  ]) {
    const check = (extra: object) =>
      verifyJudgment({ decisions: [{ id: 0, relation: "uncertain", ...extra }] }, observation, [
        { key: "日程", value: prior },
      ]);
    assert.deepEqual(check({ observation, prior }), { uncertain: ["日程"], evidence: [] });
    for (const invalid of [
      { observation },
      { prior },
      { prior, observation: "编造" },
      { observation, prior, extra: true },
    ])
      assert.throws(() => check(invalid));
  }
});
test("version feedback, scoped history, invalidation and append-only restoration", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "test",
    key = "偏好";
  const view = () => personalView(db, owner, { history: key });
  assert.equal((await view()).quality.score, null);
  await remember(db, owner, { key, value: "旧选项", evidence: "用户原话", expected: 0 });
  assert.equal((await view()).quality.score, 80);
  const helpful = { action: "helpful", key, expected: 1, revision: 1 };
  await reviewMemory(db, owner, helpful);
  await reviewMemory(db, owner, helpful);
  assert.equal((await view()).quality.score, 100);
  assert.equal((await view()).revision, 1);
  await remember(db, owner, { key, value: "错误选项", expected: 1 });
  await remember(db, owner, { key: "次日安排", value: "关联方案", depends: [key], expected: 2 });
  assert.deepEqual((await view()).quality.helpful, []);
  const bad = { action: "incorrect", key, expected: 3, revision: 2 };
  await assert.rejects(reviewMemory(db, "other", bad));
  await assert.rejects(reviewMemory(db, owner, { ...bad, agentId: "other" }));
  await reviewMemory(db, owner, bad);
  await assert.rejects(reviewMemory(db, owner, bad));
  const flagged = await view();
  assert.equal(flagged.quality.score, 0);
  assert.equal(flagged.quality.needsReview, 1);
  assert.ok(
    !(await personalContext(db, owner, "default")).some((x) => /错误选项|关联方案/.test(x.text)),
  );
  const restore = { action: "restore", expected: 4, key, revision: 1, confirm: true };
  await assert.rejects(reviewMemory(db, owner, { ...restore, confirm: false }));
  await assert.rejects(reviewMemory(db, owner, { ...restore, revision: 3 }));
  await reviewMemory(db, owner, restore);
  await assert.rejects(reviewMemory(db, owner, restore));
  const fixed = await view();
  assert.deepEqual(
    fixed.versions.map((v) => v.revision),
    [5, 4, 2, 1],
  );
  assert.equal(fixed.quality.needsReview, 0);
  assert.equal(fixed.versions[0].value, "旧选项");
  assert.equal(fixed.versions[0].review?.revision, 1);
  assert.equal(fixed.facts.filter(usable).length, 1);
  assert.equal(
    (await personalView(db, owner, { known: flagged.versions[0].known })).quality.needsReview,
    1,
  );
});
test("cannot rebind a stale dependency or revive expired versions", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const owner = "fixture",
    key = "方案";
  await remember(db, owner, { key: "条件", value: "甲", expected: 0 });
  await remember(db, owner, { key, value: "方案甲", depends: ["条件"], expected: 1 });
  await remember(db, owner, { key: "条件", value: "乙", expected: 2 });
  await remember(db, owner, {
    key,
    value: "过期",
    expected: 3,
    from: "2020-01-01T00:00:00Z",
    until: "2021-01-01T00:00:00Z",
  });
  await remember(db, owner, { key, value: "新", expected: 4 });
  for (const revision of [2, 4])
    await assert.rejects(
      reviewMemory(db, owner, { key, expected: 5, action: "restore", revision, confirm: true }),
    );
  await reviewMemory(db, owner, { key, expected: 5, revision: 5, action: "outdated" });
  assert.equal((await personalView(db, owner, {})).quality.needsReview, 1);
});
