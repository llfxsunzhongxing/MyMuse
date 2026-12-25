// A scoped fallback for interactive reads at the full snapshot limit. This
// view intentionally has no action stamp, histories, computed totals or tools.
import type { Store } from "../db.ts";
import { literalLookup, rankLocal } from "../memory-rank.ts";
import { snapshotLimit, usable } from "../personal.ts";
import { boundedMode } from "../pg-bounded.ts";
import { boundedCandidates, memoryReadCurrent, queryConstraints } from "../pg-lookup.ts";
import { pgEnabled } from "../pg-memory.ts";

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

const note = "当前仅能查阅记忆，未执行任何操作。";
const clarify = "请补充具体编号、记录名称或日期后再查询。";
const stale = "可用记忆刚刚变化，请重新查询。";
export async function boundedReadReply(
  db: Store,
  owner: string,
  agentId: string,
  raw: unknown,
  url?: string,
) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 800)
    return note + "请用不超过 800 字的文字查询。";
  const text = raw.trim();
  if (/额度|余额|合计|总计|结转|跨月汇总|总共|一共|还剩|共计/u.test(text))
    return note + "局部记录不足以计算完整台账。";
  const batch = await boundedCandidates(db, owner, agentId, text, url, async () => text);
  const { state, found } = batch;
  const { ids, topic, day, numbered, dependencies } = queryConstraints(text);
  const literal = literalLookup(text);
  const rows = state.facts
    .filter(
      (f) =>
        usable(f) &&
        f.layer === "fact" &&
        !f.key.startsWith("交通发票:") &&
        (!topic || dependencies || batch.priority.has(f.revision)) &&
        ![f.value, f.key, f.nextStep ?? ""].some(state.isRetired),
    )
    .map((f) => ({
      fact: f,
      label: [f.key, f.value, f.businessId].filter(Boolean).join(" "),
      score: batch.priority.get(f.revision) ?? 0,
    }))
    .filter((r) => !literal || literal(r.label));
  rankLocal(text, rows);
  for (const item of rows) {
    const score = found?.scores.get(item.fact.revision);
    if (score !== undefined && score >= 0.38) item.score += 1.1 + 0.3 * score;
  }
  rows.sort((a, b) => b.score - a.score || b.fact.revision - a.fact.revision);
  if (!(await memoryReadCurrent(db, owner, agentId, state))) return note + stale;
  const warning = !found || found.incomplete ? "检索结果可能不完整。" : "";
  const prefix = note + warning;
  if (!rows.length) return prefix + "没有足够的当前依据。" + clarify;
  if (dependencies) return prefix + "局部记录不足以核实完整依赖关系。";
  const idMatch = ids.length > 0 || topic || day || numbered || literal;
  if (batch.ambiguous || (idMatch && rows.length > 1)) {
    return (
      prefix +
      "有多条记录可能匹配，暂不选定。" +
      clarify +
      "\n" +
      rows
        .slice(0, 5)
        .map((c) => c.fact.key)
        .join("\n")
    );
  }
  const matches = rows.filter((r) => idMatch || r.score > 0).slice(0, 3);
  if (!matches.length) return prefix + clarify;
  return (
    prefix +
    "以下是可核对的候选记录。\n" +
    matches.map(({ fact: f }) => f.key + "（版本 " + f.revision + "）\n" + f.value).join("\n")
  );
}
