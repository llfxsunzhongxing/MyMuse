import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { judgeMemory, sharedHours, verifyJudgment } from "../apps/server/src/memory-judge.ts";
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
test("a usable alternative does not establish the choice of a restricted venue", () => {
  const observation = "新馆不再发票，西区服务中心照常。";
  const check = (value: string, text = observation, nextStep?: string) =>
    verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, text, [
      { key: "领票", value, nextStep },
    ]).uncertain;
  const pending = "领票，可能去新馆也可能去西区服务中心，地点待定";
  assert.deepEqual(check(pending), ["领票"]);
  assert.deepEqual(check("申领，究竟用东门还是西门还未决定", "东门停止受理，请改到西门。"), [
    "领票",
  ]);
  assert.deepEqual(check(pending, "新馆没有停止发票，西区服务中心照常。"), []);
  assert.deepEqual(check("新馆不办了，已经确定去西区服务中心。"), []);
  assert.deepEqual(check("领票，可能去东区也可能去西区服务中心，地点待定"), []);
  assert.deepEqual(check(pending, observation, "我确定只去西区服务中心"), []);
  assert.equal(
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation, prior: pending }] },
      observation,
      [{ key: "领票", value: pending }],
    ).evidence.length,
    1,
  );
});
test("unresolved ownership of a restricted article requires clarification, including in a pasted reference", () => {
  const observation = "东院样张暂停印刷，南院照常印刷。";
  const pending = "送去印刷，究竟是东院那份还是南院那份还要核实。";
  const outcome = (value: string, text = observation, nextStep?: string) =>
    verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, text, [
      { key: "印刷", value, nextStep },
    ]).uncertain;
  assert.deepEqual(outcome(pending), ["印刷"]);
  assert.deepEqual(outcome("安排印制，东院那份还是南院那份尚未查明。"), ["印刷"]);
  assert.deepEqual(outcome(pending, "东院没有暂停印刷，南院照常印刷。"), []);
  assert.deepEqual(outcome("我已选了南院，车票颜色还要核实。"), []);
  assert.deepEqual(outcome(pending, observation, "只印南院那份。"), []);
  assert.deepEqual(outcome("复核账单，是南院那份还是西院那份待确认。"), []);
});

test("unassigned actors cannot borrow the other person's permission", () => {
  const text = "甲方的签收权限已被收回。乙方仍有签收权。";
  const task = "核对材料，受托人到底是甲方还是乙方还没确定。";
  const evaluate = (s: string, v = task, nextStep?: string) =>
    verifyJudgment({ decisions: [{ id: 0, relation: "compatible" }] }, s, [
      { key: "签收", value: v, nextStep },
    ]).uncertain;
  assert.deepEqual(evaluate(text), ["签收"]);
  assert.deepEqual(evaluate("甲方未被收回权限，乙方也还可以签收。"), []);
  assert.deepEqual(evaluate(text, "只交给乙方签收。"), []);
  assert.deepEqual(evaluate(text, task, "已经选定乙方。"), []);
  assert.deepEqual(evaluate(text, "受托人是乙方还是丙方尚未定。"), []);
  assert.deepEqual(evaluate("如果收回甲方的权限，则由乙方签收。"), []);
});

test("only an invalid contract can be regenerated once, with the original deadline", async (t) => {
  const env = process.env;
  const before = [env.MYMUSE_MEMORY_MODEL, env.MYMUSE_MEMORY_API_KEY];
  t.after(() => {
    for (const [i, key] of ["MYMUSE_MEMORY_MODEL", "MYMUSE_MEMORY_API_KEY"].entries()) {
      if (before[i] === undefined) delete env[key];
      else env[key] = before[i];
    }
  });
  env.MYMUSE_MEMORY_MODEL = "test";
  env.MYMUSE_MEMORY_API_KEY = "test";
  const text = "新馆的票已经发完，西区服务中心正常发放。";
  const prior = [{ key: "领票", value: "领票，可能去新馆也可能去西区服务中心，地点待定" }];
  const invalid = () =>
    Response.json({
      choices: [
        {
          message: {
            content:
              '{"decisions":[{"id":0,"relation":"conflict","prior":"造假","observation":"造假"}]}',
          },
        },
      ],
    });
  const signals: unknown[] = [];
  const response = await judgeMemory(text, prior, async (_target, init) => {
    signals.push(init?.signal);
    if (signals.length === 1) return invalid();
    assert(!String(init?.body).includes("造假"));
    return Response.json({
      choices: [{ message: { content: '{"decisions":[{"id":0,"relation":"compatible"}]}' } }],
    });
  });
  assert.deepEqual(response, { uncertain: ["领票"], evidence: [] });
  assert.equal(signals.length, 2);
  assert(signals[0] && signals[0] === signals[1]);
  let requests = 0;
  assert.equal(
    await judgeMemory(text, prior, async () => {
      requests++;
      return invalid();
    }),
    undefined,
  );
  assert.equal(requests, 2);
  assert.equal(
    await judgeMemory(text, prior, async () => {
      requests++;
      return new Response(null, { status: 429 });
    }),
    undefined,
  );
  assert.equal(requests, 3);
});
test("one repair resolves only ranges from the matching source and candidate", async (t) => {
  const previous = [process.env.MYMUSE_MEMORY_MODEL, process.env.MYMUSE_MEMORY_API_KEY];
  t.after(() => {
    for (const [i, name] of ["MYMUSE_MEMORY_MODEL", "MYMUSE_MEMORY_API_KEY"].entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }
  });
  process.env.MYMUSE_MEMORY_MODEL = "test";
  process.env.MYMUSE_MEMORY_API_KEY = "test";
  const observation = "已取消夜间配送。";
  const prior = [
    { key: "甲", value: "白天送件" },
    { key: "乙", value: "当天交接", nextStep: "夜间配送" },
  ];
  const evaluate = async (source: string, candidate: string, extra = false) => {
    let n = 0;
    const result = await judgeMemory(observation, prior, async (_target, init) => {
      n++;
      const payload = JSON.parse(String(init?.body));
      const input = JSON.parse(payload.messages[1].content);
      if (n === 1) assert.equal(input.quotes, undefined);
      else {
        assert.equal(input.quotes.observation.o0, observation);
        assert.equal(input.quotes.prior[1]["s1.0"], prior[1].nextStep);
        assert(!("v0.0" in input.quotes.prior[1]));
      }
      const decisions = [
        { id: 0, relation: "compatible", ...(extra ? { explanation: "ignored" } : {}) },
        { id: 1, relation: "conflict", observation: source, prior: candidate },
      ];
      return Response.json({ choices: [{ message: { content: JSON.stringify({ decisions }) } }] });
    });
    assert.equal(n, 2);
    return result;
  };
  assert.deepEqual((await evaluate("o0", "s1.0"))?.evidence, [
    { key: "乙", observation, prior: "夜间配送" },
  ]);
  for (const [left, right] of [
    ["o0", "v0.0"],
    ["o0", "o0"],
    ["o0", "s1.5"],
    ["s1.0", "o0"],
    ["__proto__", "s1.0"],
    ["o0", "constructor"],
  ]) {
    assert.equal(await evaluate(left, right), undefined);
  }
  assert.equal(await evaluate("o0", "s1.0", true), undefined);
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

test("verified quotes alone cannot turn a revoker into an affected role", () => {
  const observation = "管理员只撤销了实习生的仓库写权限";
  const value = "我以管理员身份提交代码";
  const evaluate = (text: string, plan: string, nextStep?: string) =>
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation: text, prior: plan }] },
      text,
      [{ key: "计划", value: plan, nextStep }],
    );
  assert.deepEqual(evaluate(observation, value), { evidence: [], uncertain: [] });
  assert.equal(evaluate("系统仅收回了访客的下载权限", "我以编辑身份下载文件").evidence.length, 0);
  for (const [text, plan, step] of [
    [observation, "我以实习生身份提交代码"],
    ["管理员只撤销了管理员的仓库写权限", value],
    ["系统撤销了所有人的写权限", value],
    ["管理员只撤销了实习生的仓库写权限，随后冻结了我的账号", value],
    [observation, value, "实习生提交代码"],
    [observation, "我以管理员身份协助实习生提交代码"],
    [observation, "我提交代码"],
  ])
    assert.equal(evaluate(text, plan, step).evidence.length, 1);
  assert.throws(() =>
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation, prior: "伪造引文" }] },
      observation,
      [{ key: "计划", value }],
    ),
  );
});

test("future restrictions do not invalidate earlier single-day operations", () => {
  const check = (observation: string, prior: string, nextStep?: string) =>
    verifyJudgment(
      { decisions: [{ id: 0, relation: "conflict", observation, prior }] },
      observation,
      [{ key: "操作", value: prior, nextStep }],
    ).evidence.length;
  const tomorrow = "我的导出权限明天才会停用";
  assert.equal(check(tomorrow, "我今天导出账单"), 0);
  assert.equal(check("我的下载权限从后天起失效", "我明天下载文件"), 0);
  assert.equal(check(tomorrow, "我明天导出账单"), 1);
  assert.equal(check(tomorrow, "我今天开始每天导出账单"), 1);
  assert.equal(check(tomorrow, "我今天导出账单", "明天重新导出"), 1);
  assert.equal(check("我的导出权限今天停用", "我今天导出账单"), 1);
});

test("shared hours compare both endpoints without guessing ambiguous times", () => {
  const a = "今晚七点到九点必须留在现场";
  assert.equal(sharedHours(a, "今晚六点到八点在外就餐"), 1);
  assert.equal(sharedHours(a, "今天晚上8点至10点培训"), 1);
  assert.equal(sharedHours(a, "今晚九点到十点散步"), 0);
  assert.equal(sharedHours(a, "今天19点到21点参会"), 2);
  for (const plan of [
    "明晚七点到八点",
    "今晚八点到九点半",
    "今晚八点到九点或今晚五点到六点",
    "今晚十点到两点",
    "今天19点到26点",
    "今天七点到九点",
    "今晚六点到八点或九点到十点",
  ])
    assert.equal(sharedHours(a, plan), undefined);
});
