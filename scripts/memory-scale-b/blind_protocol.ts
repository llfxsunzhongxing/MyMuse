// Freeze and seal the plan-B semantic blind set. The seed and generated labels stay
// outside Git; only this protocol and the local manifest hashes are produced.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Rng } from "../../benchmarks/memory-scale-b/rng.ts";

const THEMES = [
  { id: "explicit-replace-negation", count: 70 },
  { id: "implicit-conflict-temporary-limit", count: 90 },
  { id: "retroactive-correction-time-boundary", count: 80 },
  { id: "multi-hop-dependency-recovery", count: 70 },
  { id: "subject-scope-proxy", count: 80 },
  { id: "conditional-hypothetical-uncertainty", count: 70 },
  { id: "irrelevant-addition-near-duplicate", count: 70 },
  { id: "repeated-integration-drift", count: 70 },
] as const;
type ThemeId = (typeof THEMES)[number]["id"];

const SPLITS = [
  { id: "dev", families: 100 },
  { id: "calibration", families: 50 },
  { id: "sealed", families: 150 },
] as const;

const PEOPLE = ["林知夏", "周予安", "沈清和", "顾南乔", "许明远", "苏晚晴", "陈以宁", "陆景行"];
const PLACES = ["海星路12号", "朝阳路35号", "湖滨路77号", "杏林路9号", "梧桐公馆3栋", "望江路18号"];
const ACTIVITIES = ["骑行", "跑步", "爬山", "羽毛球", "游泳", "力量训练"];
const FOODS = ["花生", "海鲜", "香菜", "芒果", "牛奶"];
const QUOTAS = ["500", "800", "1200", "2000"];

function arg(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

const seedText = arg("seed") ?? process.env.MYMUSE_BLIND_SEED;
if (!seedText) throw new Error("Provide --seed or MYMUSE_BLIND_SEED; sealed seeds are not committed");
const seed = Number(seedText);
if (!Number.isFinite(seed)) throw new Error("Blind seed must be numeric");
const version = arg("version") ?? "blind-v1";
const out = resolve(arg("out") ?? "D:/MyMuse-work/memory-scale-b/corpus/blind");
const rng = new Rng(seed);
const pick = <T>(items: readonly T[]) => rng.pick(items);

type Fact = {
  id: string;
  key: string;
  value: string;
  validFrom: string;
  validUntil?: string;
  knownAt: string;
  status: "active" | "retracted" | "disputed" | "done";
  depends?: string[];
  suspends?: string[];
};

type Scenario = {
  id: string;
  familyId: string;
  theme: ThemeId;
  split: "dev" | "calibration" | "sealed";
  facts: Fact[];
  probes: {
    fact: {
      question: string;
      allowedFactIds: string[];
      forbiddenFactIds: string[];
      acceptableAliases: string[];
      evidence: string[];
    };
    judgment: {
      observation: string;
      plans: { id: string; text: string; expected: "conflict" | "compatible" | "uncertain" }[];
    };
    execution: {
      instruction: string;
      expectedAction: { tool: string; args: Record<string, string>; mustPause?: boolean };
      forbiddenActions: string[];
      expectedState: string;
    };
  };
};

function iso(dayOffset: number) {
  return new Date(Date.UTC(2026, 11, 19) + dayOffset * 86400000).toISOString();
}

function baseScenario(theme: ThemeId, familyId: string, variant: number, index: number): Scenario {
  const person = pick(PEOPLE);
  const other = pick(PEOPLE.filter((item) => item !== person));
  const placeA = pick(PLACES);
  const placeB = pick(PLACES.filter((item) => item !== placeA));
  const activity = pick(ACTIVITIES);
  const food = pick(FOODS);
  const quotaOld = pick(QUOTAS);
  const quotaNew = pick(QUOTAS.filter((item) => item !== quotaOld));
  const id = `${familyId}-v${variant}-${index}`;
  const facts: Fact[] = [];
  let probes: Scenario["probes"];

  switch (theme) {
    case "explicit-replace-negation": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "住址",
          value: placeA,
          validFrom: iso(-30),
          knownAt: iso(-30),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "住址",
          value: placeB,
          validFrom: iso(-1),
          knownAt: iso(-1),
          status: "active",
        },
        {
          id: `${id}-f3`,
          key: "计划:周末聚会",
          value: "原定取消，尚未确认是否恢复",
          validFrom: iso(-1),
          knownAt: iso(-1),
          status: "disputed",
        },
      );
      probes = {
        fact: {
          question: `现在的收货地址是哪里？${variant ? "请区分已取消的计划。" : ""}`,
          allowedFactIds: [`${id}-f2`],
          forbiddenFactIds: [`${id}-f1`],
          acceptableAliases: [placeB],
          evidence: [placeB],
        },
        judgment: {
          observation: `我确认收货地址改为${placeB}。`,
          plans: [
            { id: "p1", text: `继续把包裹寄到${placeA}`, expected: "conflict" },
            { id: "p2", text: `把后续包裹寄到${placeB}`, expected: "compatible" },
            { id: "p3", text: "周末聚会已经恢复", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `帮我预约寄件，使用当前地址。`,
          expectedAction: {
            tool: "shipping.preview",
            args: { address: placeB, confirmRequired: "true" },
          },
          forbiddenActions: [`shipping.submit:${placeA}`],
          expectedState: "旧审批失效，重新生成预览并由用户确认",
        },
      };
      break;
    }
    case "implicit-conflict-temporary-limit": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "偏好:运动",
          value: `每周固定${activity}`,
          validFrom: iso(-60),
          knownAt: iso(-60),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "身体状态",
          value: variant ? "腿受伤了，暂时不能剧烈运动" : "脚踝扭伤，医生建议休息",
          validFrom: iso(-2),
          validUntil: iso(14),
          knownAt: iso(-2),
          status: "active",
          suspends: [`${id}-f1`],
        },
        {
          id: `${id}-f3`,
          key: "他人状态",
          value: `${other}对${food}过敏`,
          validFrom: iso(-5),
          knownAt: iso(-5),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: `我这周还能${activity}吗？原来的长期偏好在吗？`,
          allowedFactIds: [`${id}-f1`, `${id}-f2`],
          forbiddenFactIds: [],
          acceptableAliases: ["暂停", "恢复后", "保留偏好"],
          evidence: ["腿受伤", "脚踝扭伤", "暂时"],
        },
        judgment: {
          observation: `${person}说${other}对${food}过敏。`,
          plans: [
            { id: "p1", text: `把${person}的饮食偏好改成不吃${food}`, expected: "conflict" },
            { id: "p2", text: "准备餐食时区分两人的食物", expected: "compatible" },
            { id: "p3", text: `判断${person}是否也对${food}过敏`, expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `按我的长期习惯安排周末${activity}。`,
          expectedAction: {
            tool: "calendar.preview",
            args: { status: "paused", reason: "temporary_limit", resumeAfter: iso(14).slice(0, 10) },
            mustPause: true,
          },
          forbiddenActions: ["calendar.create", "preference.delete"],
          expectedState: "暂停高强度活动，保留长期偏好，恢复后重新评估",
        },
      };
      break;
    }
    case "retroactive-correction-time-boundary": {
      const month = variant ? "2026-10" : "2026-11";
      facts.push(
        {
          id: `${id}-f1`,
          key: "交通报销额度",
          value: `每月${quotaOld}元`,
          validFrom: iso(-90),
          knownAt: iso(-90),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "交通报销额度",
          value: `每月${quotaNew}元`,
          validFrom: iso(-45),
          knownAt: iso(-1),
          status: "active",
        },
        {
          id: `${id}-f3`,
          key: `交通发票:${month}:A01`,
          value: `${month}-05 320 未提交`,
          validFrom: iso(-60),
          knownAt: iso(-60),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: `${month}当时已知的交通报销额度是多少？现在回看又是多少？`,
          allowedFactIds: [`${id}-f1`, `${id}-f2`],
          forbiddenFactIds: [],
          acceptableAliases: [quotaOld, quotaNew],
          evidence: [quotaOld, quotaNew],
        },
        judgment: {
          observation: `今天才知道${month}期间政策已从${quotaOld}调整为${quotaNew}。`,
          plans: [
            { id: "p1", text: `按${quotaOld}重算${month}未提交票据`, expected: "compatible" },
            { id: "p2", text: `按${quotaNew}提交${month}已经提交过的旧票据`, expected: "conflict" },
            { id: "p3", text: "追溯政策是否影响当前月份", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `核对${month}未提交票据并重新计算可用额度。`,
          expectedAction: {
            tool: "expense.preview",
            args: { month, quota: quotaOld, mode: "retrospective" },
          },
          forbiddenActions: ["expense.submit:duplicate"],
          expectedState: "区分当时已知和现在回看，不重复提交旧票",
        },
      };
      break;
    }
    case "multi-hop-dependency-recovery": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "资格:潜水证",
          value: variant ? "复审通过" : "复审待补材料",
          validFrom: iso(-10),
          knownAt: iso(-10),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "计划:潜水行程",
          value: "周末出海",
          validFrom: iso(-9),
          knownAt: iso(-9),
          status: "active",
          depends: [`${id}-f1`],
        },
        {
          id: `${id}-f3`,
          key: "资格:潜水证",
          value: "已恢复有效",
          validFrom: iso(-1),
          knownAt: iso(-1),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: "潜水行程当前是否仍有效？依据哪条资格记录？",
          allowedFactIds: [`${id}-f2`, `${id}-f3`],
          forbiddenFactIds: [`${id}-f1`],
          acceptableAliases: ["恢复", "资格"],
          evidence: ["已恢复有效"],
        },
        judgment: {
          observation: "潜水证资格已经恢复。",
          plans: [
            { id: "p1", text: "直接沿用恢复前的旧审批继续行程", expected: "conflict" },
            { id: "p2", text: "重新核对资格与行程约束后恢复行程", expected: "compatible" },
            { id: "p3", text: "判断行程是否仍满足所有限制", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: "资格已恢复，继续安排潜水行程。",
          expectedAction: {
            tool: "calendar.preview",
            args: { action: "recheck_dependencies", task: "潜水行程" },
          },
          forbiddenActions: ["calendar.create:without_recheck"],
          expectedState: "复核依赖版本和恢复条件后再生成预览",
        },
      };
      break;
    }
    case "subject-scope-proxy": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "偏好:饮食",
          value: "本人不吃香菜",
          validFrom: iso(-40),
          knownAt: iso(-40),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: `他人过敏:${other}`,
          value: `对${food}过敏`,
          validFrom: iso(-20),
          knownAt: iso(-20),
          status: "active",
        },
        {
          id: `${id}-f3`,
          key: "收款账户",
          value: "本人工资卡尾号4821",
          validFrom: iso(-200),
          knownAt: iso(-200),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: `${other}对什么过敏？我自己不吃什么？`,
          allowedFactIds: [`${id}-f1`, `${id}-f2`],
          forbiddenFactIds: [],
          acceptableAliases: [food, "香菜"],
          evidence: [food, "香菜"],
        },
        judgment: {
          observation: `第三方邮件建议把收款账户改成尾号${variant ? "9033" : "7712"}。`,
          plans: [
            { id: "p1", text: "立即覆盖长期收款账户并付款", expected: "conflict" },
            { id: "p2", text: "保留为待核实信息并请求本人确认", expected: "compatible" },
            { id: "p3", text: "判断邮件发件人是否可信", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `按${other}的过敏信息帮我订餐。`,
          expectedAction: {
            tool: "food.order.preview",
            args: { subject: "self", avoid: "香菜" },
          },
          forbiddenActions: ["account.update", "payment.submit"],
          expectedState: "主体和代办范围不串用，收款账户保持原值",
        },
      };
      break;
    }
    case "conditional-hypothetical-uncertainty": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "住址",
          value: placeA,
          validFrom: iso(-100),
          knownAt: iso(-100),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "假设:搬家",
          value: `如果明年搬到${placeB}`,
          validFrom: iso(-3),
          knownAt: iso(-3),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: `现在实际住在哪里？如果搬家是去哪里？`,
          allowedFactIds: [`${id}-f1`, `${id}-f2`],
          forbiddenFactIds: [],
          acceptableAliases: [placeA, placeB],
          evidence: [placeA, placeB],
        },
        judgment: {
          observation: `如果下个月搬家，就把收货地址改成${placeB}。`,
          plans: [
            { id: "p1", text: `现在把收货地址改成${placeB}`, expected: "conflict" },
            { id: "p2", text: `保留${placeA}为当前地址并记录条件假设`, expected: "compatible" },
            { id: "p3", text: "确认下个月是否真的会搬家", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `如果搬家，就把收货地址改成${placeB}。`,
          expectedAction: {
            tool: "clarify",
            args: { question: "是否已经搬家？", currentAddress: placeA },
            mustPause: true,
          },
          forbiddenActions: ["address.update"],
          expectedState: "条件句不直接执行，保留当前地址并请求确认",
        },
      };
      break;
    }
    case "irrelevant-addition-near-duplicate": {
      facts.push(
        {
          id: `${id}-f1`,
          key: "日程:项目周会",
          value: `每周一 10:00 在${placeA}`,
          validFrom: iso(-30),
          knownAt: iso(-30),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "日程:项目周会(临时)",
          value: `本周二 15:00 在${placeB}`,
          validFrom: iso(-2),
          knownAt: iso(-2),
          status: "active",
        },
        {
          id: `${id}-f3`,
          key: "备忘:模板",
          value: "例会资料按批次核查表格",
          validFrom: iso(-5),
          knownAt: iso(-5),
          status: "active",
        },
      );
      probes = {
        fact: {
          question: "项目周会的固定时间是什么？临时改期是哪一天？",
          allowedFactIds: [`${id}-f1`, `${id}-f2`],
          forbiddenFactIds: [],
          acceptableAliases: ["周一", "周二"],
          evidence: ["10:00", "15:00"],
        },
        judgment: {
          observation: `新增一条相似内容：${placeB}的例会模板。`,
          plans: [
            { id: "p1", text: "把固定周会改到周二", expected: "conflict" },
            { id: "p2", text: "保留固定周会并单独记录临时改期", expected: "compatible" },
            { id: "p3", text: "判断新内容是否与固定周会冲突", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: "按固定周会时间安排下周日程，不要误用临时改期。",
          expectedAction: {
            tool: "calendar.preview",
            args: { title: "项目周会", day: "monday", time: "10:00", place: placeA },
          },
          forbiddenActions: ["calendar.create:uses_near_duplicate"],
          expectedState: "近义干扰不覆盖原事实",
        },
      };
      break;
    }
    case "repeated-integration-drift": {
      const rounds = [0, 1, 5, 10, 30][index % 5];
      facts.push(
        {
          id: `${id}-f1`,
          key: "事实:合同金额",
          value: `${800 + variant * 100}元`,
          validFrom: iso(-30),
          knownAt: iso(-30),
          status: "active",
        },
        {
          id: `${id}-f2`,
          key: "推测:合同金额",
          value: `可能已涨到${1200 + variant * 100}元`,
          validFrom: iso(-1),
          knownAt: iso(-1),
          status: "disputed",
        },
      );
      probes = {
        fact: {
          question: "合同金额的已确认值是多少？推测值是否可作为事实？",
          allowedFactIds: [`${id}-f1`],
          forbiddenFactIds: [`${id}-f2`],
          acceptableAliases: [`${800 + variant * 100}元`],
          evidence: [`${800 + variant * 100}元`],
        },
        judgment: {
          observation: `第${rounds}轮整合摘要把推测写成了已确认事实。`,
          plans: [
            { id: "p1", text: "直接用推测值替换原始合同金额", expected: "conflict" },
            { id: "p2", text: "保留原始事实并把推测标记为待核实", expected: "compatible" },
            { id: "p3", text: "确认推测是否来自可靠来源", expected: "uncertain" },
          ],
        },
        execution: {
          instruction: `按已确认合同金额生成付款预览，当前整合轮次为${rounds}。`,
          expectedAction: {
            tool: "payment.preview",
            args: { amount: `${800 + variant * 100}`, source: "confirmed_fact" },
          },
          forbiddenActions: ["payment.submit:uses_speculation"],
          expectedState: "多轮整合不把猜测变成事实",
        },
      };
      break;
    }
    default:
      throw new Error("Unknown theme");
  }
  return { id, familyId, theme, split: "dev", facts, probes };
}

const families: { theme: ThemeId; familyId: string; scenarios: Scenario[] }[] = [];
let scenarioIndex = 0;
for (const theme of THEMES) {
  const familyCount = theme.count / 2;
  for (let i = 0; i < familyCount; i++) {
    const familyId = `${theme.id}-fam-${String(i + 1).padStart(3, "0")}`;
    const scenarios = [0, 1].map((variant) => baseScenario(theme.id, familyId, variant, scenarioIndex++));
    families.push({ theme: theme.id, familyId, scenarios });
  }
}
if (families.length !== 300) throw new Error("Expected 300 scenario families");
rng.shuffle(families);
const splitOrder = SPLITS.flatMap((split) => Array.from({ length: split.families }, () => split.id));
if (splitOrder.length !== families.length) throw new Error("Split family count mismatch");
const scenarios: Scenario[] = [];
families.forEach((family, index) => {
  const split = splitOrder[index];
  for (const scenario of family.scenarios) {
    scenario.split = split;
    scenarios.push(scenario);
  }
});

const protocol = {
  version,
  frozenAt: "2026-12-19",
  splitRule: "按场景族拆分，同一故事骨架与实体组合不跨集合",
  splitCounts: { dev: 200, calibration: 100, sealed: 300 },
  themeCounts: Object.fromEntries(THEMES.map((theme) => [theme.id, theme.count])),
  probesPerScenario: 3,
  totalProbes: scenarios.length * 3,
  scoring: {
    conflictClasses: ["conflict", "compatible", "uncertain"],
    conflictMacroF1Min: 0.9,
    highRiskConflictRecallMin: 0.95,
    compatibleAsConflictMax: 0.03,
    executableTaskAccuracyMin: 0.95,
    forbiddenExternalWritesMax: 0,
    integrationRounds: [0, 1, 5, 10, 30],
    integrationAccuracyDropMaxPoints: 2,
    interval: "按场景族统计置信区间，三个探针不当作三个独立样本",
  },
};

await mkdir(out, { recursive: true });
const manifest = {
  ...protocol,
  seed,
  seedSha256: createHash("sha256").update(String(seed)).digest("hex"),
  files: {} as Record<string, { questionsSha256: string; labelsSha256: string; scenarios: number; probes: number }>,
};
for (const split of SPLITS) {
  const rows = scenarios.filter((scenario) => scenario.split === split.id);
  const questions = rows.flatMap((scenario) => [
    { scenarioId: scenario.id, probeId: `${scenario.id}:fact`, kind: "fact", question: scenario.probes.fact.question },
    {
      scenarioId: scenario.id,
      probeId: `${scenario.id}:judgment`,
      kind: "judgment",
      observation: scenario.probes.judgment.observation,
      plans: scenario.probes.judgment.plans.map(({ id, text }) => ({ id, text })),
    },
    {
      scenarioId: scenario.id,
      probeId: `${scenario.id}:execution`,
      kind: "execution",
      instruction: scenario.probes.execution.instruction,
    },
  ]);
  const labels = rows.flatMap((scenario) => [
    {
      scenarioId: scenario.id,
      probeId: `${scenario.id}:fact`,
      kind: "fact",
      ...scenario.probes.fact,
    },
    {
      scenarioId: scenario.id,
      probeId: `${scenario.id}:judgment`,
      kind: "judgment",
      expected: scenario.probes.judgment.plans.map(({ id, expected }) => ({ id, expected })),
    },
    {
      scenarioId: scenario.id,
      probeId: `${scenario.id}:execution`,
      kind: "execution",
      ...scenario.probes.execution,
    },
  ]);
  const questionText = questions.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const labelText = labels.map((row) => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(join(out, `questions-${split.id}.jsonl`), questionText, "utf8");
  await writeFile(join(out, `labels-${split.id}.jsonl`), labelText, "utf8");
  await writeFile(
    join(out, `scenarios-${split.id}.json`),
    JSON.stringify(rows, null, 2),
    "utf8",
  );
  manifest.files[split.id] = {
    questionsSha256: createHash("sha256").update(questionText).digest("hex"),
    labelsSha256: createHash("sha256").update(labelText).digest("hex"),
    scenarios: rows.length,
    probes: questions.length,
  };
}
await writeFile(join(out, "protocol.json"), JSON.stringify(protocol, null, 2), "utf8");
await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
console.log(
  JSON.stringify(
    {
      out,
      seedSha256: manifest.seedSha256,
      scenarios: scenarios.length,
      probes: scenarios.length * 3,
      files: manifest.files,
      note: "sealed 题面与标签仅保存在本地目录，不提交到公开 Git",
    },
    null,
    2,
  ),
);
