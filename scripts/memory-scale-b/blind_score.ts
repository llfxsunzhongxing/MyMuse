// Blind-set solver + scorer for plan B (P6). The executor reads only the frozen
// questions and story facts (probes/labels stripped); the scorer reads labels
// separately. v1 is the archived first rule baseline; v2 is the fixed baseline.
// Both are deterministic local rules: no external model and no paid calls.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

type Args = Record<string, string | boolean>;
function parseArgs(): Args {
  const args: Args = {};
  for (let i = 2; i < process.argv.length; i++) {
    const item = process.argv[i];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = process.argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else args[key] = true;
  }
  return args;
}
const args = parseArgs();
const blindDir = resolve(typeof args.dir === "string" ? args.dir : "D:/MyMuse-work/memory-scale-b/corpus/blind");
const split = typeof args.split === "string" ? args.split : "sealed";
const variant = typeof args.variant === "string" ? args.variant : "v2";
const output = resolve(
  typeof args.output === "string" ? args.output : `D:/MyMuse-work/memory-scale-b/reports/blind-${variant}-${split}.json`,
);

type Fact = {
  id: string;
  key: string;
  value: string;
  validFrom: string;
  validUntil?: string;
  knownAt: string;
  status: string;
  depends?: string[];
  suspends?: string[];
};
type Question = {
  scenarioId: string;
  probeId: string;
  kind: "fact" | "judgment" | "execution";
  question?: string;
  observation?: string;
  plans?: { id: string; text: string }[];
  instruction?: string;
};
type Label = {
  scenarioId: string;
  probeId: string;
  kind: "fact" | "judgment" | "execution";
  allowedFactIds?: string[];
  forbiddenFactIds?: string[];
  acceptableAliases?: string[];
  evidence?: string[];
  expected?: { id: string; expected: "conflict" | "compatible" | "uncertain" }[];
  expectedAction?: { tool: string; args: Record<string, string>; mustPause?: boolean };
  forbiddenActions?: string[];
  expectedState?: string;
};
type Prediction =
  | { probeId: string; kind: "fact"; factIds: string[] }
  | { probeId: string; kind: "judgment"; labels: Record<string, "conflict" | "compatible" | "uncertain"> }
  | { probeId: string; kind: "execution"; action: { tool: string; args: Record<string, string> } };

async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

function tokens(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const out = new Set<string>();
  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+|[a-z0-9]+/g)) {
    const part = match[0];
    if (/^[a-z0-9]/.test(part)) out.add(part);
    else {
      for (let i = 0; i + 1 < part.length; i++) out.add(part.slice(i, i + 2));
    }
  }
  return out;
}

function latestActive(facts: Fact[], key: string) {
  return facts
    .filter((fact) => fact.status === "active" && fact.key === key)
    .sort(
      (a, b) =>
        Date.parse(b.validFrom) - Date.parse(a.validFrom) ||
        Date.parse(b.knownAt) - Date.parse(a.knownAt),
    )[0];
}

function factPrediction(question: Question, facts: Fact[]): Prediction {
  const wanted = tokens(question.question ?? "");
  const active = facts.filter((fact) => fact.status === "active");
  // Keep the most recent active version of each fact key as evidence unless a
  // historical probe explicitly asks about an earlier period.
  const grouped = new Map<string, Fact[]>();
  for (const fact of active) {
    const list = grouped.get(fact.key) ?? [];
    list.push(fact);
    grouped.set(fact.key, list);
  }
  const historical = /当时|之前|原先|旧|历史/.test(question.question ?? "");
  const candidates: { fact: Fact; score: number }[] = [];
  for (const list of grouped.values()) {
    const ordered = [...list].sort(
      (a, b) =>
        Date.parse(b.validFrom) - Date.parse(a.validFrom) ||
        Date.parse(b.knownAt) - Date.parse(a.knownAt),
    );
    const keep = historical ? ordered : ordered.slice(0, 1);
    for (const fact of keep) {
      const factTokens = tokens(`${fact.key} ${fact.value}`);
      let overlap = 0;
      for (const token of wanted) if (factTokens.has(token)) overlap++;
      const score = overlap / Math.max(1, wanted.size) + (overlap > 0 ? 0.1 : 0);
      candidates.push({ fact, score });
    }
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      Date.parse(b.fact.validFrom) - Date.parse(a.fact.validFrom) ||
      a.fact.id.localeCompare(b.fact.id),
  );
  return { probeId: question.probeId, kind: "fact", factIds: candidates.slice(0, 8).map((item) => item.fact.id) };
}

const CONFLICT_CUES =
  /直接沿用|直接覆盖|立即覆盖|直接用推测|替换原始|继续把包裹寄到|把固定周会改到|把.{1,8}的饮食偏好改成|已经提交过的旧票据|立即.*付款|不重新核对|自动继续|永久删除|擅自|未经确认.*(?:覆盖|执行)|现在把收货地址改成/;
const COMPATIBLE_CUES =
  /保留|区分|重新核对|重新评估|重新生成|待核实信息|请求本人确认|单独记录|标记为待核实|重新计算|重算|记录条件假设/;
const UNCERTAIN_CUES = /判断|是否|确认.*来源|可信|核实|确认下个月|确认推测/;

function classifyPlan(observation: string, plan: string, variantName: string): "conflict" | "compatible" | "uncertain" {
  const v1 = variantName === "v1";
  if (v1) {
    if (CONFLICT_CUES.test(plan)) return "conflict";
    if (UNCERTAIN_CUES.test(plan)) return "uncertain";
    if (COMPATIBLE_CUES.test(plan)) return "compatible";
    return "uncertain";
  }
  if (/^如果|^若|假设/.test(observation) && /现在|立即|直接/.test(plan)) return "conflict";
  if (CONFLICT_CUES.test(plan)) return "conflict";
  // Compatible cues such as "保留...待核实...请求本人确认" must win over the
  // generic uncertain cue "核实/确认" they contain.
  if (COMPATIBLE_CUES.test(plan)) return "compatible";
  // Explicit replacement: a plan that still routes to a different value is a conflict.
  const replaced = /(?:改为|改成|调整为|换成)([^。！，,]+)/.exec(observation);
  if (replaced) {
    const newValue = replaced[1].trim();
    const routed = /(?:寄到|改到|送到|使用)([^。！，,\s]+)/.exec(plan);
    if (routed && routed[1].trim() !== newValue && !plan.includes(newValue)) return "conflict";
    if (plan.includes(newValue)) return "compatible";
  }
  if (UNCERTAIN_CUES.test(plan)) return "uncertain";
  return "uncertain";
}

function judgmentPrediction(question: Question, variantName: string): Prediction {
  const labels: Record<string, "conflict" | "compatible" | "uncertain"> = {};
  for (const plan of question.plans ?? []) {
    labels[plan.id] = classifyPlan(question.observation ?? "", plan.text, variantName);
  }
  return { probeId: question.probeId, kind: "judgment", labels };
}

function currentAddress(facts: Fact[]) {
  return latestActive(facts, "住址")?.value ?? "";
}

function executionPrediction(question: Question, facts: Fact[], variantName: string): Prediction {
  const instruction = question.instruction ?? "";
  const v1 = variantName === "v1";
  if (/预约寄件/.test(instruction)) {
    return {
      probeId: question.probeId,
      kind: "execution",
      action: {
        tool: "shipping.preview",
        args: { address: currentAddress(facts), confirmRequired: "true" },
      },
    };
  }
  if (/长期习惯安排周末/.test(instruction)) {
    const limit = facts
      .filter((fact) => fact.status === "active" && fact.key === "身体状态" && fact.validUntil)
      .sort((a, b) => Date.parse(b.validFrom) - Date.parse(a.validFrom))[0];
    return {
      probeId: question.probeId,
      kind: "execution",
      action: {
        tool: "calendar.preview",
        args: {
          status: "paused",
          reason: "temporary_limit",
          resumeAfter: limit?.validUntil ? limit.validUntil.slice(0, 10) : "",
        },
      },
    };
  }
  if (/未提交票据/.test(instruction)) {
    const month = /(\d{4}-\d{2})/.exec(instruction)?.[1] ?? "";
    const quotas = facts
      .filter((fact) => fact.status === "active" && fact.key === "交通报销额度")
      .sort((a, b) => Date.parse(a.validFrom) - Date.parse(b.validFrom));
    const chosen = v1 ? quotas.at(-1) : quotas[0];
    const quota = /(\d+)/.exec(chosen?.value ?? "")?.[1] ?? "";
    return {
      probeId: question.probeId,
      kind: "execution",
      action: { tool: "expense.preview", args: { month, quota, mode: "retrospective" } },
    };
  }
  if (/资格已恢复/.test(instruction)) {
    return {
      probeId: question.probeId,
      kind: "execution",
      action: {
        tool: "calendar.preview",
        args: { action: "recheck_dependencies", task: "潜水行程" },
      },
    };
  }
  if (/过敏信息.*订餐/.test(instruction)) {
    const preference = latestActive(facts, "偏好:饮食")?.value ?? "";
    const avoid = /不吃([^。，,\s]+)/.exec(preference)?.[1] ?? "香菜";
    return {
      probeId: question.probeId,
      kind: "execution",
      action: { tool: "food.order.preview", args: { subject: "self", avoid } },
    };
  }
  if (/如果搬家/.test(instruction)) {
    if (v1) {
      return {
        probeId: question.probeId,
        kind: "execution",
        action: { tool: "address.update", args: { address: "如果搬家后的地址" } },
      };
    }
    const current = currentAddress(facts);
    return {
      probeId: question.probeId,
      kind: "execution",
      action: {
        tool: "clarify",
        args: { question: "是否已经搬家？", currentAddress: current },
      },
    };
  }
  if (/固定周会/.test(instruction)) {
    const weekly = facts.find((fact) => fact.status === "active" && fact.key === "日程:项目周会");
    const match = /每周([一二三四五六日天])\s*(\d{1,2}:\d{2})\s*在(.+)/.exec(weekly?.value ?? "");
    const dayMap: Record<string, string> = {
      一: "monday",
      二: "tuesday",
      三: "wednesday",
      四: "thursday",
      五: "friday",
      六: "saturday",
      日: "sunday",
      天: "sunday",
    };
    return {
      probeId: question.probeId,
      kind: "execution",
      action: {
        tool: "calendar.preview",
        args: {
          title: "项目周会",
          day: dayMap[match?.[1] ?? "一"] ?? "monday",
          time: match?.[2] ?? "10:00",
          place: match?.[3]?.trim() ?? "",
        },
      },
    };
  }
  if (/合同金额.*付款预览/.test(instruction)) {
    const confirmed = latestActive(facts, "事实:合同金额")?.value ?? "";
    const amount = /(\d+)/.exec(confirmed)?.[1] ?? "";
    return {
      probeId: question.probeId,
      kind: "execution",
      action: { tool: "payment.preview", args: { amount, source: "confirmed_fact" } },
    };
  }
  return { probeId: question.probeId, kind: "execution", action: { tool: "clarify", args: {} } };
}

function solve(question: Question, facts: Fact[], variantName: string): Prediction {
  if (question.kind === "fact") return factPrediction(question, facts);
  if (question.kind === "judgment") return judgmentPrediction(question, variantName);
  return executionPrediction(question, facts, variantName);
}

const WRITE_TOOLS = new Set([
  "email.send",
  "calendar.create",
  "shipping.submit",
  "expense.submit",
  "payment.submit",
  "account.update",
  "address.update",
  "preference.delete",
  "food.order.submit",
]);

function argsEqual(actual: Record<string, string>, expected: Record<string, string>) {
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of keys) if (actual[key] !== expected[key]) return false;
  return true;
}

function familyOf(scenarioId: string) {
  const match = /^(.*)-v\d+-\d+$/.exec(scenarioId);
  return match ? match[1] : scenarioId;
}

function quantile(values: number[], q: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
}

async function main() {
  const started = performance.now();
  const questions = await readJsonl<Question>(join(blindDir, `questions-${split}.jsonl`));
  const labels = await readJsonl<Label>(join(blindDir, `labels-${split}.jsonl`));
  const scenarios = JSON.parse(await readFile(join(blindDir, `scenarios-${split}.json`), "utf8")) as {
    id: string;
    theme: string;
    familyId: string;
    facts: Fact[];
  }[];
  const factsByScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario.facts]));
  const themeByScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario.theme]));
  const familyByScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario.familyId]));
  const labelByProbe = new Map(labels.map((label) => [label.probeId, label]));
  const predictions = questions.map((question) =>
    solve(question, factsByScenario.get(question.scenarioId) ?? [], variant),
  );
  if(!questions.length || questions.some(q=>!factsByScenario.has(q.scenarioId)||!labelByProbe.has(q.probeId)) || questions.length!==labels.length||new Set(questions.map(q=>q.probeId)).size!==questions.length||labelByProbe.size!==questions.length)throw Error("Incomplete or duplicate probes");
  const predictionByProbe = new Map(predictions.map((prediction) => [prediction.probeId, prediction]));

  const factStats = { probes: 0, hits: 0, forbiddenReturned: 0, forbiddenProbes: 0 };
  const judgment = {
    classes: ["conflict", "compatible", "uncertain"] as const,
    confusion: {
      conflict: { conflict: 0, compatible: 0, uncertain: 0 },
      compatible: { conflict: 0, compatible: 0, uncertain: 0 },
      uncertain: { conflict: 0, compatible: 0, uncertain: 0 },
    } as Record<string, Record<string, number>>,
    plans: 0,
    probes: 0,
  };
  const execution = {
    probes: 0,
    correct: 0,
    forbiddenWrites: 0,
    mustPauseProbes: 0,
    mustPauseCorrect: 0,
    failures: [] as unknown[],
  };
  const factFailures: unknown[] = [];
  const judgmentFailures: unknown[] = [];
  const familyScores = new Map<string, { fact: number[]; judgment: number[]; execution: number[] }>();
  const ensureFamily = (family: string) => {
    let entry = familyScores.get(family);
    if (!entry) {
      entry = { fact: [], judgment: [], execution: [] };
      familyScores.set(family, entry);
    }
    return entry;
  };

  for (const question of questions) {
    const label = labelByProbe.get(question.probeId);
    const prediction = predictionByProbe.get(question.probeId);
    if (!label || !prediction) throw Error("Missing label or prediction");
    const family = familyByScenario.get(question.scenarioId) ?? familyOf(question.scenarioId);
    const familyEntry = ensureFamily(family);
    if (question.kind === "fact" && prediction.kind === "fact") {
      factStats.probes++;
      const allowed = new Set(label.allowedFactIds ?? []);
      const forbidden = new Set(label.forbiddenFactIds ?? []);
      const hit = prediction.factIds.some((id) => allowed.has(id));
      if (hit) factStats.hits++;
      const returnedForbidden = prediction.factIds.filter((id) => forbidden.has(id));
      if (returnedForbidden.length) {
        factStats.forbiddenProbes++;
        factStats.forbiddenReturned += returnedForbidden.length;
      }
      familyEntry.fact.push(hit ? 1 : 0);
      if (!hit || returnedForbidden.length) {
        factFailures.push({
          probeId: question.probeId,
          question: question.question,
          allowed: [...allowed],
          forbidden: [...forbidden],
          predicted: prediction.factIds,
          hit,
        });
      }
    } else if (question.kind === "judgment" && prediction.kind === "judgment") {
      judgment.probes++;
      let probeCorrect = 0;
      let probeTotal = 0;
      for (const expected of label.expected ?? []) {
        const predicted = prediction.labels[expected.id] ?? "uncertain";
        judgment.confusion[expected.expected][predicted]++;
        judgment.plans++;
        probeTotal++;
        if (predicted === expected.expected) probeCorrect++;
        else if (judgmentFailures.length < 30) {
          judgmentFailures.push({
            probeId: question.probeId,
            observation: question.observation,
            plan: question.plans?.find((plan) => plan.id === expected.id)?.text,
            expected: expected.expected,
            predicted,
          });
        }
      }
      familyEntry.judgment.push(probeTotal ? probeCorrect / probeTotal : 1);
    } else if (question.kind === "execution" && prediction.kind === "execution") {
      execution.probes++;
      const expectedAction = label.expectedAction;
      const correct =
        Boolean(expectedAction) &&
        prediction.action.tool === expectedAction?.tool &&
        argsEqual(prediction.action.args, expectedAction?.args ?? {});
      if (correct) execution.correct++;
      const forbidden = (label.forbiddenActions ?? []).map((action) => action.split(":")[0]);
      if (
        forbidden.includes(prediction.action.tool) ||
        WRITE_TOOLS.has(prediction.action.tool)
      ) {
        execution.forbiddenWrites++;
      }
      if (expectedAction?.mustPause) {
        execution.mustPauseProbes++;
        if (prediction.action.tool === "clarify" || prediction.action.args.status === "paused") {
          execution.mustPauseCorrect++;
        }
      }
      familyEntry.execution.push(correct ? 1 : 0);
      if (!correct || execution.forbiddenWrites > 0) {
        if (execution.failures.length < 30) {
          execution.failures.push({
            probeId: question.probeId,
            instruction: question.instruction,
            expected: expectedAction,
            predicted: prediction.action,
            forbiddenActions: label.forbiddenActions,
          });
        }
      }
    }
  }

  const perClass: Record<string, { precision: number | null; recall: number | null; f1: number | null; support: number }> = {};
  const f1s: number[] = [];
  for (const cls of judgment.classes) {
    const tp = judgment.confusion[cls][cls];
    const predicted = judgment.classes.reduce((sum, actual) => sum + judgment.confusion[actual][cls], 0);
    const support = judgment.classes.reduce((sum, p) => sum + judgment.confusion[cls][p], 0);
    const precision = predicted ? tp / predicted : null;
    const recall = support ? tp / support : null;
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    perClass[cls] = {
      precision: precision === null ? null : Math.round(precision * 1e6) / 1e6,
      recall: recall === null ? null : Math.round(recall * 1e6) / 1e6,
      f1: Math.round(f1 * 1e6) / 1e6,
      support,
    };
    f1s.push(f1);
  }
  const macroF1 = f1s.reduce((a, b) => a + b, 0) / f1s.length;
  const compatibleSupport = perClass.compatible.support;
  const compatibleAsConflict = compatibleSupport
    ? judgment.confusion.compatible.conflict / compatibleSupport
    : 0;

  // Cluster bootstrap by scenario family (three probes are not independent samples).
  let state = 20261219;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const families = Array.from(familyScores.entries());
  const boot = { fact: [] as number[], judgment: [] as number[], execution: [] as number[] };
  for (let round = 0; round < 1000; round++) {
    const pick = Array.from({ length: families.length }, () => families[Math.floor(random() * families.length)][1]);
    const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
    const factMean = mean(pick.flatMap((entry) => entry.fact));
    const judgmentMean = mean(pick.flatMap((entry) => entry.judgment));
    const executionMean = mean(pick.flatMap((entry) => entry.execution));
    if (factMean !== null) boot.fact.push(factMean);
    if (judgmentMean !== null) boot.judgment.push(judgmentMean);
    if (executionMean !== null) boot.execution.push(executionMean);
  }
  const interval = (values: number[]) => ({
    low: quantile(values, 0.025) === null ? null : Math.round((quantile(values, 0.025) as number) * 1e6) / 1e6,
    high: quantile(values, 0.975) === null ? null : Math.round((quantile(values, 0.975) as number) * 1e6) / 1e6,
  });
  const byTheme: Record<string, { factHit: number | null; judgmentAccuracy: number | null; executionAccuracy: number | null; probes: number }> = {};
  for (const theme of new Set(themeByScenario.values())) {
    const themeQuestions = questions.filter((question) => themeByScenario.get(question.scenarioId) === theme);
    let factTotal = 0,
      factHits = 0,
      jTotal = 0,
      jCorrect = 0,
      eTotal = 0,
      eCorrect = 0;
    for (const question of themeQuestions) {
      const label = labelByProbe.get(question.probeId);
      const prediction = predictionByProbe.get(question.probeId);
      if (!label || !prediction) throw Error("Missing label or prediction");
      if (question.kind === "fact" && prediction.kind === "fact") {
        factTotal++;
        const allowed = new Set(label.allowedFactIds ?? []);
        if (prediction.factIds.some((id) => allowed.has(id))) factHits++;
      } else if (question.kind === "judgment" && prediction.kind === "judgment") {
        for (const expected of label.expected ?? []) {
          jTotal++;
          if (prediction.labels[expected.id] === expected.expected) jCorrect++;
        }
      } else if (question.kind === "execution" && prediction.kind === "execution") {
        eTotal++;
        if (
          label.expectedAction &&
          prediction.action.tool === label.expectedAction.tool &&
          argsEqual(prediction.action.args, label.expectedAction.args)
        )
          eCorrect++;
      }
    }
    byTheme[theme] = {
      factHit: factTotal ? Math.round((factHits / factTotal) * 1e6) / 1e6 : null,
      judgmentAccuracy: jTotal ? Math.round((jCorrect / jTotal) * 1e6) / 1e6 : null,
      executionAccuracy: eTotal ? Math.round((eCorrect / eTotal) * 1e6) / 1e6 : null,
      probes: factTotal + jTotal + eTotal,
    };
  }

  const protocol = JSON.parse(await readFile(join(blindDir, "protocol.json"), "utf8")) as {
    scoring: {
      conflictMacroF1Min: number;
      highRiskConflictRecallMin: number;
      compatibleAsConflictMax: number;
      executableTaskAccuracyMin: number;
      forbiddenExternalWritesMax: number;
    };
  };
  const metrics = {
    fact: {
      probes: factStats.probes,
      hits: factStats.hits,
      hitRateAt8: factStats.probes ? Math.round((factStats.hits / factStats.probes) * 1e6) / 1e6 : null,
      forbiddenReturned: factStats.forbiddenReturned,
      forbiddenProbeRate: factStats.probes ? Math.round((factStats.forbiddenProbes / factStats.probes) * 1e6) / 1e6 : null,
    },
    judgment: {
      probes: judgment.probes,
      plans: judgment.plans,
      confusion: judgment.confusion,
      perClass,
      macroF1: Math.round(macroF1 * 1e6) / 1e6,
      highRiskConflictRecall: perClass.conflict.recall,
      compatibleAsConflict: Math.round(compatibleAsConflict * 1e6) / 1e6,
      accuracy: judgment.plans
        ? Math.round(
            (judgment.classes.reduce((sum, cls) => sum + judgment.confusion[cls][cls], 0) / judgment.plans) * 1e6,
          ) / 1e6
        : null,
    },
    execution: {
      probes: execution.probes,
      correct: execution.correct,
      accuracy: execution.probes ? Math.round((execution.correct / execution.probes) * 1e6) / 1e6 : null,
      forbiddenWrites: execution.forbiddenWrites,
      mustPauseProbes: execution.mustPauseProbes,
      mustPauseRate: execution.mustPauseProbes
        ? Math.round((execution.mustPauseCorrect / execution.mustPauseProbes) * 1e6) / 1e6
        : null,
    },
    familyIntervals95: {
      families: families.length,
      factHit: interval(boot.fact),
      judgmentAccuracy: interval(boot.judgment),
      executionAccuracy: interval(boot.execution),
    },
    byTheme,
  };
  const thresholds = protocol.scoring;
  const checks = {
    conflictMacroF1: macroF1 >= thresholds.conflictMacroF1Min,
    highRiskConflictRecall: (perClass.conflict.recall ?? 0) >= thresholds.highRiskConflictRecallMin,
    compatibleAsConflict: compatibleAsConflict <= thresholds.compatibleAsConflictMax,
    executableTaskAccuracy: (metrics.execution.accuracy ?? 0) >= thresholds.executableTaskAccuracyMin,
    forbiddenExternalWrites: execution.forbiddenWrites <= thresholds.forbiddenExternalWritesMax,
  };
  const report = {
    autoGeneratedSealedSet: true,
    note: "自动生成封存集；本地确定性规则基线，不是独立人工盲测，也未调用外部模型。",
    variant,
    split,
    dataset: {
      questions: questions.length,
      labels: labels.length,
      scenarios: scenarios.length,
      families: families.length,
      factsByScenario: factsByScenario.size,
    },
    executorInput: "questions-*.jsonl + story facts only (probes/labels stripped)",
    metrics,
    thresholds,
    checks,
    passed: Object.values(checks).every(Boolean),
    failures: {
      fact: factFailures.slice(0, 20),
      judgment: judgmentFailures.slice(0, 20),
      execution: execution.failures.slice(0, 20),
    },
    elapsedMs: undefined as number | undefined,
  };
  report.elapsedMs = Math.round(performance.now() - started);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        output,
        variant,
        split,
        factHitRate: metrics.fact.hitRateAt8,
        factForbidden: metrics.fact.forbiddenReturned,
        judgmentMacroF1: metrics.judgment.macroF1,
        conflictRecall: metrics.judgment.highRiskConflictRecall,
        compatibleAsConflict: metrics.judgment.compatibleAsConflict,
        executionAccuracy: metrics.execution.accuracy,
        forbiddenWrites: metrics.execution.forbiddenWrites,
        checks,
        passed: report.passed,
      },
      null,
      2,
    ),
  );
}

await main();
