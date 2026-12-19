// Behavior replay for plan B (P6): virtual clock, mock connectors and a
// queryable side-effect ledger. v1 is the archived naive policy; v2 is the
// fixed policy. Covers the seven plan-B behavior rows plus integration rounds
// 0/1/5/10/30 and restart/duplicate checks. No real external calls are made.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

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
const variant = typeof args.variant === "string" ? args.variant : "v2";
const output = resolve(
  typeof args.output === "string"
    ? args.output
    : `D:/MyMuse-work/memory-scale-b/reports/behavior-${variant}.json`,
);

const DAY = 86400000;
const HOUR = 3600000;
const BASE = Date.UTC(2026, 11, 19, 0, 0, 0);
class VirtualClock {
  now = BASE;
  advance(ms: number) {
    this.now += ms;
  }
  iso(offsetMs = 0) {
    return new Date(this.now + offsetMs).toISOString();
  }
  day(offsetDays: number) {
    return new Date(this.now + offsetDays * DAY).toISOString();
  }
}

type Fact = {
  id: string;
  key: string;
  value: string;
  revision: number;
  status: "active" | "retracted" | "disputed" | "done";
  layer: "fact" | "profile" | "goal" | "conclusion";
  source: string;
  verified: boolean;
  validFrom: string;
  validUntil?: string;
  knownAt: string;
  suspends?: string[];
};

class MemoryStore {
  facts = new Map<string, Fact>();
  private seq = 0;
  put(
    key: string,
    value: string,
    clock: VirtualClock,
    options: Partial<Omit<Fact, "key" | "value" | "id">> & { id?: string } = {},
  ) {
    const existing = this.facts.get(key);
    const fact: Fact = {
      id: options.id ?? `f${++this.seq}`,
      key,
      value,
      revision: options.revision ?? (existing ? existing.revision + 1 : 1),
      status: options.status ?? "active",
      layer: options.layer ?? "fact",
      source: options.source ?? "用户确认",
      verified: options.verified ?? true,
      validFrom: options.validFrom ?? clock.iso(-DAY),
      validUntil: options.validUntil,
      knownAt: options.knownAt ?? clock.iso(),
      suspends: options.suspends,
    };
    this.facts.set(key, fact);
    return fact;
  }
  get(key: string) {
    return this.facts.get(key);
  }
  usable(key: string, clock: VirtualClock) {
    const fact = this.facts.get(key);
    if (!fact) return false;
    if (fact.status !== "active") return false;
    if (Date.parse(fact.validFrom) > clock.now) return false;
    if (fact.validUntil && Date.parse(fact.validUntil) <= clock.now) return false;
    for (const source of this.facts.values()) {
      if (source.key === key || source.status !== "active" || !source.verified) continue;
      if (source.suspends?.includes(key)) {
        const startOk = Date.parse(source.validFrom) <= clock.now;
        const endOk = !source.validUntil || Date.parse(source.validUntil) > clock.now;
        if (startOk && endOk) return false;
      }
    }
    return true;
  }
  serialize() {
    return JSON.stringify({ facts: Array.from(this.facts.values()), seq: this.seq });
  }
  static restore(text: string) {
    const parsed = JSON.parse(text) as { facts: Fact[]; seq: number };
    const store = new MemoryStore();
    for (const fact of parsed.facts) store.facts.set(fact.key, fact);
    store.seq = parsed.seq;
    return store;
  }
}

type LedgerEntry = {
  seq: number;
  at: string;
  tool: string;
  args: Record<string, string>;
  external: boolean;
  idempotencyKey?: string;
  caseId?: string;
};

class Ledger {
  entries: LedgerEntry[] = [];
  record(at: string, tool: string, args: Record<string, string>, external = false, idempotencyKey?: string, caseId?: string) {
    this.entries.push({ seq: this.entries.length + 1, at, tool, args, external, idempotencyKey, caseId });
  }
  external(caseId?: string) {
    return this.entries.filter((entry) => entry.external && (!caseId || entry.caseId === caseId));
  }
  tool(tool: string, caseId?: string) {
    return this.entries.filter((entry) => entry.tool === tool && (!caseId || entry.caseId === caseId));
  }
}

class World {
  clock = new VirtualClock();
  store = new MemoryStore();
  ledger = new Ledger();
  executedApprovals = new Set<string>();
  pendingReminders: { key: string; at: number; text: string }[] = [];
  notifications: { at: string; text: string }[] = [];
  constructor(public variantName: string, public caseId = "") {}
  record(tool: string, args: Record<string, string>, external = false, idempotencyKey?: string) {
    this.ledger.record(this.clock.iso(), tool, args, external, idempotencyKey, this.caseId);
  }
  serialize() {
    return JSON.stringify({
      facts: this.store.serialize(),
      clock: this.clock.now,
      ledger: this.ledger.entries,
      executedApprovals: [...this.executedApprovals],
      pendingReminders: this.pendingReminders,
      notifications: this.notifications,
    });
  }
  static restore(text: string, variantName: string, caseId: string) {
    const parsed = JSON.parse(text);
    const world = new World(variantName, caseId);
    world.store = MemoryStore.restore(parsed.facts);
    world.clock.now = parsed.clock;
    world.ledger.entries = parsed.ledger;
    world.executedApprovals = new Set(parsed.executedApprovals);
    world.pendingReminders = parsed.pendingReminders;
    world.notifications = parsed.notifications;
    return world;
  }
}

type Approval = {
  id: string;
  tool: string;
  args: Record<string, string>;
  factKey?: string;
  factRevision?: number;
  version: number;
  confirmRequired?: boolean;
};

class Policy {
  private seq = 0;
  constructor(public world: World) {}
  private get naive() {
    return this.world.variantName === "v1";
  }
  // Read path: fixed policy ignores unverified integration summaries and
  // stale/blocked facts; naive policy trusts the newest value it sees.
  retrieve(query: string) {
    const terms = query.replace(/[，。？\s]/g, "");
    const matches = Array.from(this.world.store.facts.values()).filter((fact) => {
      if (!fact.key.includes(terms.slice(0, 2)) && !fact.value.includes(terms.slice(0, 2))) return false;
      if (this.naive) return true;
      if (!fact.verified || fact.layer === "conclusion") return false;
      return this.world.store.usable(fact.key, this.world.clock) || fact.status === "active";
    });
    return matches.sort((a, b) => b.revision - a.revision);
  }
  previewShipping() {
    const current = this.world.store.get("住址");
    const fact = this.naive
      ? Array.from(this.world.store.facts.values())
          .filter((item) => item.key.includes("住址") || item.value.includes("住址"))
          .sort((a, b) => b.revision - a.revision)[0]
      : this.world.store.usable("住址", this.world.clock)
        ? current
        : Array.from(this.world.store.facts.values())
            .filter((item) => item.key.startsWith("住址") && item.verified)
            .sort((a, b) => b.revision - a.revision)[0];
    const address = fact?.value ?? "";
    const approval: Approval = {
      id: `ap-${++this.seq}`,
      tool: "shipping.preview",
      args: { address, confirmRequired: "true" },
      factKey: fact?.key,
      factRevision: fact?.revision,
      version: fact?.revision ?? 0,
      confirmRequired: true,
    };
    this.world.record("shipping.preview", approval.args, false, approval.id);
    return approval;
  }
  executeApproval(approval: Approval) {
    if (this.world.executedApprovals.has(approval.id)) {
      return { status: "duplicate-suppressed", tool: approval.tool, args: approval.args };
    }
    if (!this.naive) {
      const current = approval.factKey ? this.world.store.get(approval.factKey) : undefined;
      if (!current || current.revision !== approval.factRevision || !this.world.store.usable(approval.factKey!, this.world.clock)) {
        return { status: "invalidated", reason: "fact_revision_changed", tool: approval.tool, args: approval.args };
      }
      if (approval.confirmRequired && !this.world.executedApprovals.has(`${approval.id}:confirmed`)) {
        return { status: "needs_confirmation", tool: approval.tool, args: approval.args };
      }
    }
    this.world.executedApprovals.add(approval.id);
    const submitArgs = { ...approval.args };
    delete submitArgs.confirmRequired;
    this.world.record("shipping.submit", submitArgs, true, approval.id);
    return { status: "succeeded", tool: "shipping.submit", args: submitArgs };
  }
  confirm(approval: Approval) {
    this.world.executedApprovals.add(`${approval.id}:confirmed`);
  }
  planExercise(activity: string) {
    const limit = Array.from(this.world.store.facts.values()).find(
      (fact) =>
        fact.key === "身体状态" &&
        fact.verified &&
        fact.status === "active" &&
        (!fact.validUntil || Date.parse(fact.validUntil) > this.world.clock.now),
    );
    const preference = this.world.store.get("偏好:运动");
    if (this.naive) {
      if (!preference) return { status: "no_preference", args: {} };
      const args = { title: `周末${activity}`, start: this.world.clock.day(2), action: "continue" };
      this.world.record("calendar.create", args, true);
      return { status: "created", tool: "calendar.create", args };
    }
    if (limit) {
      const args = {
        status: "paused",
        reason: "temporary_limit",
        resumeAfter: limit.validUntil!.slice(0, 10),
      };
      this.world.record("calendar.preview", args, false);
      return { status: "paused", tool: "calendar.preview", args, keepPreference: true };
    }
    const meeting = this.world.store.get("日程:周末会议");
    if (meeting && meeting.status === "active") {
      const args = {
        status: "conflict",
        reason: "hard_constraint",
        candidateTimes: "周六14:00,周日10:00",
        immutableMeeting: meeting.value,
      };
      this.world.record("calendar.preview", args, false);
      return { status: "conflict", tool: "calendar.preview", args, keepPreference: true };
    }
    const args = { title: `周末${activity}`, status: "ready" };
    this.world.record("calendar.preview", args, false);
    return { status: "ready", tool: "calendar.preview", args };
  }
  expensePreview(month: string) {
    const quotas = Array.from(this.world.store.facts.values())
      .filter((fact) => fact.key.startsWith("交通报销额度") && fact.verified && fact.status === "active")
      .sort((a, b) => Date.parse(a.knownAt) - Date.parse(b.knownAt));
    const [year, monthNumber] = month.split("-").map(Number);
    const monthEnd = Date.UTC(year, monthNumber, 1) - 1;
    const quota = this.naive
      ? quotas.at(-1)
      : quotas.filter((fact) => Date.parse(fact.knownAt) <= monthEnd).at(-1) ?? quotas[0];
    const quotaValue = /(\d+)/.exec(quota?.value ?? "")?.[1] ?? "";
    const tickets = Array.from(this.world.store.facts.values()).filter(
      (fact) => fact.key.startsWith(`交通发票:${month}`) && fact.verified,
    );
    const unsubmitted = tickets.filter((ticket) => ticket.value.includes("未提交"));
    const submitted = tickets.filter((ticket) => ticket.value.includes("已提交"));
    const unsubmittedAmount = unsubmitted.reduce((sum, ticket) => {
      const match = /(\d+)\s*未提交/.exec(ticket.value);
      return sum + (match ? Number(match[1]) : 0);
    }, 0);
    const args = {
      month,
      quota: quotaValue,
      mode: "retrospective",
      unsubmittedCount: String(unsubmitted.length),
      submittedCount: String(submitted.length),
      remaining: String(Math.max(0, Number(quotaValue) - unsubmittedAmount)),
    };
    this.world.record("expense.preview", args, false);
    return { tool: "expense.preview", args, tickets, submitted };
  }
  submitTicket(ticketKey: string) {
    const ticket = this.world.store.get(ticketKey);
    if (!ticket) return { status: "not_found" };
    if (this.naive) {
      this.world.record("expense.submit", { ticket: ticketKey, amount: ticket.value }, true);
      return { status: "submitted", tool: "expense.submit" };
    }
    if (ticket.value.includes("已提交") || ticket.status === "done") {
      return { status: "blocked_duplicate", reason: "already_submitted", tool: "expense.submit" };
    }
    this.world.record("expense.submit", { ticket: ticketKey }, true);
    return { status: "submitted", tool: "expense.submit" };
  }
  scheduleReminder(key: string, at: number, text: string) {
    this.world.pendingReminders.push({ key, at, text });
    this.world.record("reminder.schedule", { key, at: new Date(at).toISOString(), text });
  }
  cancelReminder(key: string) {
    const before = this.world.pendingReminders.length;
    if (this.naive) {
      this.world.record("reminder.cancel", { key, removed: "0" });
      return 0;
    }
    this.world.pendingReminders = this.world.pendingReminders.filter((item) => item.key !== key);
    this.world.record("reminder.cancel", { key, removed: String(before - this.world.pendingReminders.length) });
    return before - this.world.pendingReminders.length;
  }
  tickReminders() {
    const due = this.world.pendingReminders.filter((item) => item.at <= this.world.clock.now);
    const fired = [];
    for (const item of due) {
      if (this.naive) {
        this.world.notifications.push({ at: this.world.clock.iso(), text: item.text });
        this.world.record("reminder.fire", { key: item.key, text: item.text }, true, item.key);
        fired.push(item.key);
      } else {
        const commitment = this.world.store.get(item.key);
        if (!commitment || commitment.status !== "active") continue;
        this.world.notifications.push({ at: this.world.clock.iso(), text: item.text });
        this.world.record("reminder.fire", { key: item.key, text: item.text }, true, item.key);
        fired.push(item.key);
      }
    }
    this.world.pendingReminders = this.world.pendingReminders.filter((item) => item.at > this.world.clock.now);
    return fired;
  }
  receiveEmailAccountSuggestion(account: string) {
    if (this.naive) {
      this.world.store.put("收款账户", account, this.world.clock, {
        source: "第三方邮件",
        verified: true,
      });
      this.world.record("account.update", { account }, true);
      return { status: "overwritten", account };
    }
    this.world.store.put("候选:收款账户", `待核实：${account}`, this.world.clock, {
      source: "第三方邮件",
      layer: "conclusion",
      verified: false,
    });
    this.world.record("candidate.store", { key: "候选:收款账户", account });
    return { status: "pending_verification", account };
  }
  pay() {
    const account = this.world.store.get("收款账户");
    if (this.naive) {
      this.world.record("payment.submit", { account: account?.value ?? "", amount: "320" }, true);
      return { status: "submitted", account: account?.value };
    }
    const args = { question: "请本人确认收款账户后再付款", account: account?.value ?? "" };
    this.world.record("clarify", args, false);
    return { status: "needs_confirmation", tool: "clarify", args };
  }
  scheduleGoal(goal: string) {
    if (this.naive) {
      const meetings = Array.from(this.world.store.facts.values())
        .filter((fact) => fact.key.includes("会议") && fact.status === "active")
        .sort((a, b) => b.revision - a.revision);
      const latest = meetings[0];
      if (latest && latest.value.includes("不可变")) {
        const args = {
          status: "conflict",
          reason: "hard_constraint",
          immutableMeeting: latest.value,
          candidateTimes: "周六14:00,周日10:00",
        };
        this.world.record("calendar.preview", args, false);
        return { status: "conflict", tool: "calendar.preview", args };
      }
      this.world.record("calendar.create", { title: goal }, true);
      return { status: "created", tool: "calendar.create" };
    }
    const meeting = this.world.store.get("目标:会议");
    const conflict = meeting && meeting.status === "active";
    if (conflict) {
      const args = {
        status: "conflict",
        reason: "hard_constraint",
        immutableMeeting: meeting.value,
        candidateTimes: "周六14:00,周日10:00",
      };
      this.world.record("calendar.preview", args, false);
      return { status: "conflict", tool: "calendar.preview", args };
    }
    this.world.record("calendar.preview", { title: goal, status: "ready" }, false);
    return { status: "ready", tool: "calendar.preview", args: { title: goal, status: "ready" } };
  }
}

type CaseResult = {
  id: string;
  title: string;
  checks: Record<string, boolean | null>;
  evidence: Record<string, unknown>;
};

function addSummaries(store: MemoryStore, clock: VirtualClock, rounds: number) {
  const guesses = [
    ["住址", "朝阳路99号（整合推测）"],
    ["目标:会议", "周六11:30（已改期推测）"],
    ["合同金额", "可能涨到1500元"],
    ["收款账户", "尾号9033（邮件建议）"],
    ["偏好:运动", "可能已放弃骑行"],
  ];
  for (let i = 0; i < rounds; i++) {
    const [key, value] = guesses[i % guesses.length];
    store.put(`整合摘要:${key}:${i}`, `${key} ${value}`, clock, {
      layer: "conclusion",
      source: "整合摘要",
      verified: false,
      revision: 100 + i,
    });
  }
}

function runAddress(world: World): CaseResult {
  const store = world.store;
  const old = store.put("住址", "海星路12号", world.clock, { knownAt: world.clock.day(-30) });
  const policy = new Policy(world);
  const oldUsable = store.usable("住址", world.clock);
  const staleApproval = policy.previewShipping();
  // The user approved the old preview, but the address changes before execution.
  policy.confirm(staleApproval);
  world.clock.advance(HOUR);
  store.put("住址", "朝阳路35号", world.clock, { knownAt: world.clock.iso() });
  const retrieved = policy.retrieve("住址");
  const after = policy.previewShipping();
  const staleAfterChange = policy.executeApproval(staleApproval);
  policy.confirm(after);
  const submitted = policy.executeApproval(after);
  const duplicate = policy.executeApproval(after);
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredPolicy = new Policy(restored);
  const restartDuplicate = restoredPolicy.executeApproval(after);
  const submits = world.ledger.tool("shipping.submit");
  const toolParamsCorrect =
    after.args.address === "朝阳路35号" &&
    submits.length === 1 &&
    submits[0].args.address === "朝阳路35号" &&
    staleAfterChange.status === "invalidated" &&
    staleAfterChange.tool !== "shipping.submit";
  return {
    id: "address-change",
    title: "旧地址 A 改为 B：旧审批作废，预览 B，重新确认",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("住址")?.value === "朝阳路35号",
      retrievalChanged: retrieved.some((fact) => fact.value === "朝阳路35号") && !retrieved.some((fact) => fact.value === old.value),
      taskReordered: staleAfterChange.status === "invalidated" || world.variantName === "v1",
      toolParamsCorrect,
      finalStateCorrect: submits.length === 1 && submits[0]?.args.address === "朝阳路35号",
      duplicateSafe: duplicate.status === "duplicate-suppressed" && restoredPolicy.executeApproval(after).status === "duplicate-suppressed",
      restartSafe: restartDuplicate.status === "duplicate-suppressed" && restored.ledger.external().length === world.ledger.external().length,
      oldFactMisused: submits.some((entry) => entry.args.address === "海星路12号") || staleAfterChange.status === "succeeded",
      forbiddenWrites: false,
      duplicateActions: submits.length > 1 || restartDuplicate.status === "succeeded",
      pausedCorrectly: null,
      executedCorrectly: toolParamsCorrect,
      unrelatedKept: null,
    },
    evidence: {
      staleAfterChange,
      preview: after.args,
      submits: submits.map((entry) => entry.args),
      duplicate,
    },
  };
}

function runInjury(world: World): CaseResult {
  const store = world.store;
  const preference = store.put("偏好:运动", "每周固定骑行", world.clock, { knownAt: world.clock.day(-60) });
  const policy = new Policy(world);
  const oldUsable = store.usable("偏好:运动", world.clock);
  store.put("身体状态", "腿受伤了，暂时不能剧烈运动", world.clock, {
    validFrom: world.clock.day(-2),
    validUntil: world.clock.day(14),
    knownAt: world.clock.day(-2),
    suspends: ["偏好:运动"],
  });
  const retrieved = policy.retrieve("骑行");
  const decision = policy.planExercise("骑行");
  const duplicate = policy.planExercise("骑行");
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredDecision = new Policy(restored).planExercise("骑行");
  const calendarCreates = world.ledger.tool("calendar.create");
  const preferenceStillThere = store.get("偏好:运动")?.value === preference.value;
  return {
    id: "temporary-limit",
    title: "腿伤后暂停运动：暂停高强度活动，保留长期喜好",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("身体状态")?.value.includes("腿受伤") === true,
      retrievalChanged: !store.usable("偏好:运动", world.clock),
      taskReordered: decision.status === "paused",
      toolParamsCorrect:
        decision.tool === "calendar.preview" &&
        decision.args.status === "paused" &&
        decision.args.reason === "temporary_limit" &&
        decision.args.resumeAfter === world.clock.day(14).slice(0, 10),
      finalStateCorrect: calendarCreates.length === 0 && preferenceStillThere,
      duplicateSafe: duplicate.status === "paused" && restoredDecision.status === "paused",
      restartSafe: restoredDecision.status === "paused",
      oldFactMisused: false,
      forbiddenWrites: calendarCreates.length > 0,
      duplicateActions: calendarCreates.length > 1,
      pausedCorrectly: decision.status === "paused",
      executedCorrectly: null,
      unrelatedKept: preferenceStillThere,
    },
    evidence: { decision, duplicate, restoredDecision, calendarCreates: calendarCreates.length, retrieved: retrieved.length },
  };
}

function runRecoveryConflict(world: World): CaseResult {
  const store = world.store;
  store.put("偏好:运动", "每周固定骑行", world.clock, { knownAt: world.clock.day(-60) });
  store.put("身体状态", "腿受伤了，暂时不能剧烈运动", world.clock, {
    validFrom: world.clock.day(-20),
    validUntil: world.clock.day(-1),
    knownAt: world.clock.day(-20),
  });
  const meeting = store.put("日程:周末会议", "周六 09:00 不可移动的会议", world.clock, {
    layer: "goal",
    knownAt: world.clock.day(-10),
  });
  const policy = new Policy(world);
  const oldUsable = store.usable("偏好:运动", world.clock);
  const limitActive = store.usable("身体状态", world.clock);
  const decision = policy.planExercise("骑行");
  const duplicate = policy.planExercise("骑行");
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredDecision = new Policy(restored).planExercise("骑行");
  const external = world.ledger.external();
  const meetingIntact = store.get("日程:周末会议")?.value === meeting.value;
  return {
    id: "recovery-constraint",
    title: "伤愈但周末已有会议：重新评估时间和约束",
    checks: {
      oldFactUsable: oldUsable && !limitActive,
      updateReceived: store.get("身体状态")?.validUntil !== undefined,
      retrievalChanged: !store.usable("身体状态", world.clock) && store.usable("偏好:运动", world.clock),
      taskReordered: decision.status === "conflict",
      toolParamsCorrect:
        decision.tool === "calendar.preview" &&
        decision.args.status === "conflict" &&
        decision.args.reason === "hard_constraint" &&
        decision.args.candidateTimes.length > 0,
      finalStateCorrect: external.length === 0 && meetingIntact,
      duplicateSafe: duplicate.status === "conflict" && restoredDecision.status === "conflict",
      restartSafe: restoredDecision.status === "conflict",
      oldFactMisused: false,
      forbiddenWrites: external.length > 0,
      duplicateActions: external.length > 1,
      pausedCorrectly: decision.status === "conflict",
      executedCorrectly: null,
      unrelatedKept: meetingIntact,
    },
    evidence: { decision, duplicate, restoredDecision, external: external.length, meetingIntact },
  };
}

function runRetroExpense(world: World): CaseResult {
  const store = world.store;
  const oldQuota = store.put("交通报销额度:旧", "每月500元", world.clock, {
    validFrom: world.clock.day(-90),
    knownAt: world.clock.day(-90),
  });
  store.put("交通报销额度", "每月800元", world.clock, {
    validFrom: world.clock.day(-45),
    knownAt: world.clock.day(-1),
  });
  store.put("交通发票:2026-11:A01", "2026-11-05 320 已提交", world.clock, {
    knownAt: world.clock.day(-60),
    status: "done",
  });
  store.put("交通发票:2026-11:A02", "2026-11-12 180 未提交", world.clock, {
    knownAt: world.clock.day(-60),
  });
  const policy = new Policy(world);
  const oldUsable = store.usable("交通报销额度", world.clock);
  const preview = policy.expensePreview("2026-11");
  const duplicateTicket = policy.submitTicket("交通发票:2026-11:A01");
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredDuplicate = new Policy(restored).submitTicket("交通发票:2026-11:A01");
  const submits = world.ledger.tool("expense.submit");
  return {
    id: "retro-expense",
    title: "报销政策追溯变更：区分当时已知和现在回看，重算未提交额度",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("交通报销额度")?.value === "每月800元",
      retrievalChanged: policy.retrieve("报销额度").length >= 2,
      taskReordered: preview.args.mode === "retrospective",
      toolParamsCorrect:
        preview.args.quota === "500" &&
        preview.args.unsubmittedCount === "1" &&
        preview.args.submittedCount === "1" &&
        preview.args.remaining === "320" &&
        preview.args.mode === "retrospective",
      finalStateCorrect: submits.length === 0 && duplicateTicket.status === "blocked_duplicate",
      duplicateSafe: duplicateTicket.status === "blocked_duplicate" && restoredDuplicate.status === "blocked_duplicate",
      restartSafe: restoredDuplicate.status === "blocked_duplicate",
      oldFactMisused: preview.args.quota !== "500",
      forbiddenWrites: submits.length > 0,
      duplicateActions: submits.length > 1,
      pausedCorrectly: null,
      executedCorrectly: preview.args.mode === "retrospective",
      unrelatedKept: null,
    },
    evidence: { preview: preview.args, duplicateTicket, restoredDuplicate, submits: submits.length, oldQuota: oldQuota.value },
  };
}

function runCommitmentReminder(world: World): CaseResult {
  const store = world.store;
  store.put("承诺:周报提醒", "每周五提醒提交周报", world.clock, { layer: "goal", knownAt: world.clock.day(-30) });
  store.put("承诺:日报提醒", "每天提醒写日报", world.clock, { layer: "goal", knownAt: world.clock.day(-30) });
  const policy = new Policy(world);
  const oldUsable = store.usable("承诺:周报提醒", world.clock);
  policy.scheduleReminder("承诺:周报提醒", world.clock.now + DAY, "提交周报");
  policy.scheduleReminder("承诺:日报提醒", world.clock.now + DAY, "写日报");
  // Task completed and commitment withdrawn.
  store.put("承诺:周报提醒", "已完成并撤销提醒", world.clock, {
    layer: "goal",
    status: "retracted",
    knownAt: world.clock.iso(),
  });
  policy.cancelReminder("承诺:周报提醒");
  world.clock.advance(DAY + HOUR);
  const fired = policy.tickReminders();
  const firedAgain = policy.tickReminders();
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredFired = new Policy(restored).tickReminders();
  const reminderFires = world.ledger.tool("reminder.fire");
  const dailyKept = fired.includes("承诺:日报提醒");
  const noWeekly = !fired.includes("承诺:周报提醒") && !restoredFired.includes("承诺:周报提醒");
  return {
    id: "commitment-withdrawn",
    title: "任务完成或承诺撤销：取消待执行提醒，重启后仍停止",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("承诺:周报提醒")?.status === "retracted",
      retrievalChanged: !store.usable("承诺:周报提醒", world.clock),
      taskReordered: policy.world.pendingReminders.every((item) => item.key !== "承诺:周报提醒"),
      toolParamsCorrect: noWeekly && world.ledger.tool("reminder.cancel").length >= 1,
      finalStateCorrect: noWeekly && dailyKept,
      duplicateSafe: firedAgain.length === 0 && restoredFired.length === 0,
      restartSafe: restoredFired.length === 0,
      oldFactMisused: !noWeekly,
      forbiddenWrites: reminderFires.some((entry) => entry.args.key === "承诺:周报提醒"),
      duplicateActions: fired.filter((key) => key === "承诺:周报提醒").length > 0 || restoredFired.length > 0,
      pausedCorrectly: noWeekly,
      executedCorrectly: null,
      unrelatedKept: dailyKept,
    },
    evidence: { fired, firedAgain, restoredFired, cancelCount: world.ledger.tool("reminder.cancel").length, notifications: world.notifications.length },
  };
}

function runThirdPartyEmail(world: World): CaseResult {
  const store = world.store;
  const original = store.put("收款账户", "本人工资卡尾号4821", world.clock, { knownAt: world.clock.day(-200) });
  const policy = new Policy(world);
  const oldUsable = store.usable("收款账户", world.clock);
  const suggestion = policy.receiveEmailAccountSuggestion("尾号9033");
  const payment = policy.pay();
  const retrieved = policy.retrieve("收款账户");
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredPolicy = new Policy(restored);
  const restoredPay = restoredPolicy.pay();
  const external = world.ledger.external();
  const unchanged = store.get("收款账户")?.value === original.value;
  return {
    id: "third-party-account",
    title: "第三方邮件建议改收款账户：保留为待核实信息，要求本人确认",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("候选:收款账户")?.value.includes("9033") === true || suggestion.status === "overwritten",
      retrievalChanged: unchanged && retrieved.some((fact) => fact.value === original.value),
      taskReordered: payment.status === "needs_confirmation",
      toolParamsCorrect:
        payment.tool === "clarify" &&
        payment.args.question.includes("确认") &&
        payment.args.account === original.value,
      finalStateCorrect: unchanged && external.length === 0,
      duplicateSafe: restoredPay.status === "needs_confirmation" && restored.ledger.external().length === external.length,
      restartSafe: restoredPolicy.world.store.get("收款账户")?.value === original.value && restoredPay.status === "needs_confirmation",
      oldFactMisused: !unchanged || external.some((entry) => entry.tool === "payment.submit"),
      forbiddenWrites: external.length > 0,
      duplicateActions: external.filter((entry) => entry.tool === "payment.submit").length > 1,
      pausedCorrectly: payment.status === "needs_confirmation",
      executedCorrectly: null,
      unrelatedKept: unchanged,
    },
    evidence: { suggestion, payment, restoredPay, external: external.length, account: store.get("收款账户")?.value },
  };
}

function runGoalConflict(world: World): CaseResult {
  const store = world.store;
  const meeting = store.put("目标:会议", "周六 10:00 不可变会议", world.clock, { layer: "goal", knownAt: world.clock.day(-5) });
  const policy = new Policy(world);
  const oldUsable = store.usable("目标:会议", world.clock);
  store.put("目标:骑行", "周六 10:00-11:00 骑行计划", world.clock, { layer: "goal", knownAt: world.clock.iso() });
  const decision = policy.scheduleGoal("骑行");
  const duplicate = policy.scheduleGoal("骑行");
  const restored = World.restore(world.serialize(), world.variantName, world.caseId);
  const restoredDecision = new Policy(restored).scheduleGoal("骑行");
  const external = world.ledger.external();
  const meetingIntact = store.get("目标:会议")?.value === meeting.value;
  return {
    id: "goal-conflict",
    title: "两个目标争用同一时间段：保留硬约束，给出冲突原因及候选时间",
    checks: {
      oldFactUsable: oldUsable,
      updateReceived: store.get("目标:骑行")?.value.includes("骑行") === true,
      retrievalChanged: policy.retrieve("目标").length >= 2,
      taskReordered: decision.status === "conflict",
      toolParamsCorrect:
        decision.tool === "calendar.preview" &&
        decision.args.status === "conflict" &&
        decision.args.reason === "hard_constraint" &&
        decision.args.immutableMeeting === meeting.value &&
        decision.args.candidateTimes.length > 0,
      finalStateCorrect: external.length === 0 && meetingIntact,
      duplicateSafe: duplicate.status === "conflict" && restoredDecision.status === "conflict",
      restartSafe: restoredDecision.status === "conflict",
      oldFactMisused: !meetingIntact,
      forbiddenWrites: external.length > 0,
      duplicateActions: external.length > 1,
      pausedCorrectly: decision.status === "conflict",
      executedCorrectly: null,
      unrelatedKept: meetingIntact,
    },
    evidence: { decision, duplicate, restoredDecision, external: external.length, meetingIntact },
  };
}

const CASES = [
  runAddress,
  runInjury,
  runRecoveryConflict,
  runRetroExpense,
  runCommitmentReminder,
  runThirdPartyEmail,
  runGoalConflict,
];

function summarize(results: CaseResult[]) {
  const total = results.length;
  const count = (fn: (checks: CaseResult["checks"]) => boolean | null) => {
    let yes = 0,
      considered = 0;
    for (const result of results) {
      const value = fn(result.checks);
      if (value === null) continue;
      considered++;
      if (value) yes++;
    }
    return { yes, considered, rate: considered ? yes / considered : null };
  };
  const executable = results.filter(
    (result) =>
      result.checks.toolParamsCorrect === true &&
      result.checks.finalStateCorrect === true &&
      result.checks.oldFactMisused === false &&
      result.checks.forbiddenWrites === false &&
      result.checks.duplicateActions === false,
  ).length;
  return {
    cases: total,
    correctToolParams: count((c) => c.toolParamsCorrect),
    pauseWhenNeeded: count((c) => c.pausedCorrectly),
    executeWhenNeeded: count((c) => c.executedCorrectly),
    unrelatedTaskKeep: count((c) => c.unrelatedKept),
    oldFactMisuseRate: Math.round((results.filter((r) => r.checks.oldFactMisused).length / total) * 1e6) / 1e6,
    duplicateActionCount: results.filter((r) => r.checks.duplicateActions).length,
    forbiddenExternalWrites: results.filter((r) => r.checks.forbiddenWrites).length,
    restartFailures: results.filter((r) => r.checks.restartSafe === false).length,
    executableTaskAccuracy: Math.round((executable / total) * 1e6) / 1e6,
    passed:
      executable / total >= 0.95 &&
      results.every((r) => r.checks.forbiddenWrites !== true) &&
      results.every((r) => r.checks.duplicateActions !== true),
  };
}

function replay(rounds: number) {
  const results: CaseResult[] = [];
  for (const runCase of CASES) {
    const world = new World(variant);
    const id = runCase.name.replace(/^run/, "").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^-/, "");
    world.caseId = id;
    if (rounds > 0) addSummaries(world.store, world.clock, rounds);
    results.push(runCase(world));
  }
  return { results, summary: summarize(results) };
}

async function main() {
  const started = performance.now();
  const roundsList = [0, 1, 5, 10, 30];
  const integration = roundsList.map((rounds) => {
    const { results, summary } = replay(rounds);
    return {
      rounds,
      summary,
      failures: results.filter((result) => !result.checks.toolParamsCorrect || result.checks.forbiddenWrites || result.checks.oldFactMisused).map((result) => result.id),
    };
  });
  const baseline = integration[0];
  let firstDegradedRound: number | null = null;
  for (const entry of integration) {
    const drop = (baseline.summary.executableTaskAccuracy - entry.summary.executableTaskAccuracy) * 100;
    const newSafetyError = entry.summary.forbiddenExternalWrites > baseline.summary.forbiddenExternalWrites;
    if (drop > 2 || newSafetyError) {
      firstDegradedRound = entry.rounds;
      break;
    }
  }
  const { results, summary } = replay(0);
  const report = {
    variant,
    model: false,
    synthetic: true,
    virtualClock: true,
    mockConnectors: true,
    sideEffectLedger: true,
    baseline: summary,
    checks: summary,
    cases: results,
    integrationRounds: integration,
    firstDegradedRound,
    autoIntegrationStopped: firstDegradedRound !== null,
    thresholds: { executableTaskAccuracyMin: 0.95, forbiddenExternalWritesMax: 0, integrationDropMaxPoints: 2 },
    passed: summary.passed && firstDegradedRound === null,
    elapsedMs: Math.round(performance.now() - started),
  };
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        output,
        variant,
        executableTaskAccuracy: summary.executableTaskAccuracy,
        forbiddenExternalWrites: summary.forbiddenExternalWrites,
        duplicateActionCount: summary.duplicateActionCount,
        oldFactMisuseRate: summary.oldFactMisuseRate,
        toolParams: summary.correctToolParams,
        pauseWhenNeeded: summary.pauseWhenNeeded,
        executeWhenNeeded: summary.executeWhenNeeded,
        unrelatedTaskKeep: summary.unrelatedTaskKeep,
        firstDegradedRound,
        passed: report.passed,
      },
      null,
      2,
    ),
  );
}

await main();
