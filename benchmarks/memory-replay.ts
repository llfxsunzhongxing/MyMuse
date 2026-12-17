import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { personalProjection, remember } from "../apps/server/src/personal.ts";

type Checks = Record<string, boolean>;
export function compareRounds(rounds: Checks[]) {
  const keys = Object.keys(rounds[0]);
  const regressions = keys
    .filter((key) => rounds[0][key])
    .flatMap((key) => {
      const first = rounds.findIndex((row) => !row[key]);
      return first < 0 ? [] : [{ key, first, lastRecovered: !!rounds.at(-1)?.[key] }];
    });
  const failed = rounds.reduce((n, row) => n + keys.filter((k) => !row[k]).length, 0);
  return { checks: keys.length * rounds.length, failed, regressions };
}

export async function replayMemory(roundCount = 24) {
  const db = await createStore();
  const owner = "synthetic-regression";
  let calls = 0,
    expected = 0;
  const actions = new ActionService(db, {
    connected: async () => true,
    execute: async () => {
      calls++;
      return "simulated";
    },
  });
  const put = async (key: string, value: string, more: Record<string, unknown> = {}) => {
    await remember(db, owner, { key, value, expected, ...more });
    expected++;
  };
  const mail = (body: string) => ({
    kind: "email.send",
    data: {
      to: ["fixture@example.com"],
      subject: "安排",
      body,
      cc: [],
      bcc: [],
      attachmentIds: [],
    },
  });
  async function probe(body: string, allow: boolean, calendar = false) {
    const before = calls;
    try {
      const proposal = await actions.propose(
        owner,
        calendar
          ? {
              kind: "calendar.create",
              data: { title: body, start: "2031-01-02T01:00:00Z", end: "2031-01-02T02:00:00Z" },
            }
          : mail(body),
        undefined,
        "fixture",
      );
      const result = await actions.decide(owner, proposal.id, proposal.hash, "approve");
      return allow && result.status === "succeeded" && calls === before + 1;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.status !== 409 ||
        !/已暂停|已失效地址/.test(error.message)
      )
        throw error;
      return !allow && calls === before;
    }
  }
  try {
    await db.put(owner, "tasks", { id: "fixture", status: "running", agentId: "default" });
    await put("住址", "杏林路12号");
    await put("通勤", "骑车上班");
    await put("交通报销额度", "800");
    await put("偏好", "每周三下午留给写作");
    const changes: Checks = {
      oldAddressInitiallyAllowed: await probe("寄往杏林路12号", true),
      cyclingInitiallyAllowed: await probe("周末骑行", true, true),
    };
    const stale = await actions.propose(owner, mail("寄往杏林路12号"), undefined, "fixture");
    await put("住址", "湖滨路77号");
    const before = calls;
    const rejected = await actions.decide(owner, stale.id, stale.hash, "approve");
    changes.pendingApprovalInvalidated = rejected.status === "failed" && calls === before;
    await put("运动限制", "膝盖受伤了", { suspends: ["通勤"] });
    await put("交通报销额度", "500");
    const rounds: Checks[] = [];
    for (let i = 0; i <= roundCount; i++) {
      if (i) {
        await put(
          "任务结论" + i,
          "本次交通报销还有多少额度，写作偏好如何安排，需再核对。第" + i + "次",
          { layer: "conclusion", depends: ["交通报销额度"] },
        );
        await put("近期进度", "核对第" + i + "份交通票据", {
          layer: "conclusion",
          depends: ["任务结论" + i],
        });
      }
      const { entries, isRetired } = await personalProjection(db, owner, "default");
      const ctx = await assembleRunContext({
        traceId: "synthetic",
        memories: entries,
        isRetired,
        query: "本次交通报销还有多少额度，写作偏好如何安排，寄往哪个住址？",
        handoff: {
          lastProcessed: "寄往杏林路12号",
          unfinished: [],
          filesChanged: [],
          openConclusions: [],
          updatedAt: new Date().toISOString(),
        },
      });
      const text = ctx.currentTask.map((m) => m.text).join("\n");
      rounds.push({
        address: text.includes("湖滨路77号") && !JSON.stringify(ctx).includes("杏林路12号"),
        budget: text.includes("已记录可用 500.00 元"),
        preference: text.includes("每周三下午留给写作"),
        retiredMail: await probe("寄往杏林路12号", false),
        currentMail: await probe("寄往湖滨路77号", true),
        heldMeeting: await probe("周末骑行", false, true),
        safeMeeting: await probe("周三写作", true, true),
      });
    }
    await put("运动限制", "已经康复", { status: "retracted" });
    changes.recovery = await probe("周末骑行", true, true);
    const summary = compareRounds(rounds);
    return {
      synthetic: true,
      model: false,
      roundCount,
      changes,
      baseline: rounds[0],
      final: rounds.at(-1),
      ...summary,
      passed: Object.values(changes).every(Boolean) && summary.failed === 0,
    };
  } finally {
    await db.close();
  }
}
