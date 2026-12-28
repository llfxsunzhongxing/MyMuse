// A scoped fallback for interactive reads at the full snapshot limit. This
// view intentionally has no action stamp, histories, computed totals or tools.
import type { Store } from "../db.ts";
import { clippedQuestion, rankLocal, readFragment } from "../memory-rank.ts";
import { type Fact, snapshotLimit, usable } from "../personal.ts";
import { boundedMode } from "../pg-bounded.ts";
import { boundedCandidates, memoryReadCurrent } from "../pg-lookup.ts";
import { type DisplayRetry, pgEnabled } from "../pg-memory.ts";
import type { ReadFilters } from "../read-constraints.ts";
import { dayShortlist, idChoices } from "../read-order.ts";

export async function needsBoundedRead(db: Store, owner: string, agentId: string) {
  if (!pgEnabled() || boundedMode() !== "on") return false;
  const { rows } = await db.query<{ limited: boolean }>(
    `
  SELECT CASE WHEN coalesce((SELECT max(revision) FROM personal_events WHERE owner=$1 AND agent_id=$2),0)>=$3
    THEN EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 ORDER BY revision OFFSET ($3-1) LIMIT 1)
    ELSE false END AS limited`,
    [owner, agentId, snapshotLimit],
  );
  return rows[0].limited;
}

export function canDisplay(f: Fact, retired: (text: string) => boolean) {
  return (
    usable(f) &&
    f.layer === "fact" &&
    !f.key.startsWith("交通发票:") &&
    ![f.value, f.key, f.nextStep ?? ""].some(retired)
  );
}

function show(f: Fact) {
  return f.key + "（版本 " + f.revision + "）\n" + f.value;
}

export const readNote = "当前仅能查阅记忆，未执行任何操作。";
const note = readNote;
const clarify = "请补充具体编号、记录名称或日期后再查询。";
const stale = "可用记忆刚刚变化，请重新查询。";
export async function boundedReadReply(
  db: Store,
  owner: string,
  agentId: string,
  raw: unknown,
  url?: string,
  context?: {
    filters: ReadFilters;
    expected?: number;
    selectedRevision?: number;
    retry?: DisplayRetry;
    // Typed choices for a touch client. Never parse buttons out of untrusted fact text.
    choices?: (rows: { key: string; revision: number; day: string }[]) => void;
    offer?: (
      reply: string,
      state: { revision: number; instant: string; boundary?: string },
    ) => void;
  },
) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 800)
    return note + "请用不超过 800 字的文字查询。";
  const text = raw.trim();
  // A copied candidate is a pointer, not an authorization. Re-resolve it
  // under this caller's scope and the current time. Never fall back to a
  // similar key, silently switch versions, or choose on an appended action.
  if (/^查看记录「/u.test(text)) {
    const match = /^查看记录「([\p{L}\p{N}_.:-]{1,80})」版本 ([1-9]\d{0,15})[。]?$/u.exec(text);
    if (!match || !Number.isSafeInteger(Number(match[2])))
      return note + "请只复制一行候选记录，保留名称和版本号。";
    const [, key, revision] = match;
    const { state } = await boundedCandidates(db, owner, agentId, key, undefined, async () => key, {
      key,
    });
    const fact = state.facts.find((f) => f.key === key && f.revision === Number(revision));
    if (
      !fact ||
      !canDisplay(fact, state.isRetired) ||
      !(await memoryReadCurrent(db, owner, agentId, state))
    )
      return note + "这条记录当前不可用，请重新查询。";
    return note + "\n" + show(fact);
  }

  const fragment = readFragment(text);
  if (!fragment && clippedQuestion(text))
    return note + "这段话可能包含操作要求。若只想查阅，请用「」标明原文并单独提问。";
  if (/额度|余额|合计|总计|结转|跨月汇总|总共|一共|还剩|共计/u.test(fragment?.intent ?? text))
    return note + "局部记录不足以计算完整台账。";
  const batch = await boundedCandidates(
    db,
    owner,
    agentId,
    text,
    url,
    async () => text,
    context?.filters,
    "display",
    context?.retry,
  );
  const { state, found } = batch;
  if (context?.expected !== undefined && context.expected !== state.revision) return note + stale;
  const { ids, topic, day, numbered, dependencies, literals, key, issue } = batch.constraints;
  if (issue === "scope")
    return note + "只能查阅当前用户和当前助手的记录，无法核实所要求的隐私范围。";
  if (issue === "date") return note + "请提供一个有效的生效日期。";
  if (issue === "conflict") return note + "补充的条件与前面的查询冲突，请重新描述。";
  const visible = new Map(
    state.facts.filter((f) => canDisplay(f, state.isRetired)).map((f) => [f.revision, f]),
  );
  // A dependency query has one selectable row per root. Require the full
  // direct evidence group, including exact versions and display permission.
  const rows = [...visible.values()]
    .filter(
      (f) =>
        !dependencies ||
        (batch.roots.has(f.revision) &&
          f.depends.every((d) => visible.get(d.revision)?.key === d.key)),
    )
    .map((f) => ({
      fact: f,
      value: f.value,
      label: [f.key, f.value, f.businessId].filter(Boolean).join(" "),
      score: batch.priority.get(f.revision) ?? 0,
    }));
  const detail = batch.constraints.detail;
  rankLocal(detail ?? text, rows);
  for (const item of rows) {
    const score = found?.scores.get(item.fact.revision);
    if (detail !== "" && score !== undefined && score >= 0.38) item.score += 1.1 + 0.3 * score;
  }
  rows.sort((a, b) => b.score - a.score || (detail === "" ? 0 : b.fact.revision - a.fact.revision));
  if (batch.ambiguous && detail === "") {
    const list = dayShortlist(
      rows,
      (row) => row.fact.layer === "fact",
      (row) => batch.dayRank.get(row.fact.revision) ?? 0,
    );
    const shown = new Set(list);
    rows.splice(0, rows.length, ...list, ...rows.filter((row) => !shown.has(row)));
  }
  if (batch.ambiguous && !day && !dependencies && !literals.length && !topic && !key)
    idChoices(text, batch.constraints.businessId, rows, (row) => row.fact.layer === "goal");
  if (!(await memoryReadCurrent(db, owner, agentId, state))) return note + stale;
  const warning = !found || found.incomplete ? "检索结果可能不完整。" : "";
  const prefix = note + warning;
  if (
    context?.selectedRevision !== undefined &&
    (rows.length !== 1 || rows[0].fact.revision !== context.selectedRevision)
  )
    return note + stale;
  if (!rows.length && !batch.quoteLimited) return prefix + "没有足够的当前依据。" + clarify;
  const idMatch =
    ids.length > 0 || topic || day || numbered || literals.length || key || dependencies;
  if (batch.ambiguous || (idMatch && rows.length > 1)) {
    context?.choices?.(
      rows.slice(0, 5).map(({ fact }) => ({
        key: fact.key,
        revision: fact.revision,
        day: new Date(fact.from).toISOString().slice(0, 10),
      })),
    );
    const hints = [
      !batch.constraints.businessId && "补充编号",
      !day && "补充日期 YYYY-MM-DD",
      !key && "补充名称（完整记录名）",
      !context?.filters.quote && "补充原文「至少八个字」",
    ].filter(Boolean);
    const more =
      context?.offer && hints.length
        ? (rows.length ? "可回复“第一条”这样的序号，或单独回复" : "请单独回复") +
          hints.join("、") +
          "。"
        : "也可以带上更多线索重新查询。";
    const response =
      prefix +
      (batch.quoteLimited
        ? "线索覆盖范围较大，有多条记录可能匹配，暂时无法确认。"
        : "有多条记录可能匹配，暂不选定。") +
      (!rows.length
        ? ""
        : dependencies
          ? "下方可单独查阅当前记录。"
          : context?.choices
            ? "请点选记录查看当前版本。"
            : "请复制下方一行继续查阅。") +
      more +
      (rows.length && !context?.choices ? "\n" : "") +
      (context?.choices ? [] : rows)
        .slice(0, 5)
        .map(
          ({ fact }, index) =>
            index +
            1 +
            " · 生效日 " +
            new Date(fact.from).toISOString().slice(0, 10) +
            "（UTC）\n查看记录「" +
            fact.key +
            "」版本 " +
            fact.revision,
        )
        .join("\n");
    if (hints.length) context?.offer?.(response, state);
    return response;
  }
  if (dependencies) {
    const root = rows[0].fact;
    const evidence = root.depends.map((d) => show(visible.get(d.revision)!));
    if (evidence.length > 8 || evidence.join("\n").length > 5200)
      return prefix + "直接依据较多，请指定一条上游记录进行查阅。";
    return (
      prefix +
      "以下仅列出已核对的直接依据。\n当前记录\n" +
      show(root) +
      "\n直接依据\n" +
      evidence.join("\n")
    );
  }
  const matches = rows.filter((r) => idMatch || r.score > 0).slice(0, 3);
  if (!matches.length) return prefix + clarify;
  return prefix + "以下是可核对的候选记录。\n" + matches.map(({ fact }) => show(fact)).join("\n");
}
