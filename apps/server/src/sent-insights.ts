import { createHash } from "node:crypto";
import type { Mail } from "../../../packages/domain/src/index.ts";
import type { Store } from "./db.ts";
import { requireAutonomousEgress } from "./engine/external-content.ts";
import { AppError } from "./errors.ts";
import type { PlatformService } from "./platform.ts";
import type { WorkspaceService } from "./workspace.ts";

type Draft = {
  key: string;
  layer: "profile" | "goal";
  value: string;
  source: string;
  evidence: string;
  dates: string[];
};
const fingerprint = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
const localDate = (m: Mail) =>
  new Date(Date.parse(m.date) + 8 * 3600000).toISOString().slice(0, 10);
const quote =
  /^(?:>|-{2,}\s*(?:Original Message|Forwarded message|原始邮件|转发)|On .{0,400}wrote:|在.{0,400}写道[：:]|发件人[：:]|From:|--\s*$)/i;
function sentences(body: string) {
  const result: string[] = [];
  for (const line of body.slice(0, 8000).split(/\r?\n/)) {
    if (quote.test(line.trim())) break;
    for (const part of line.split(/[。！!?？；;]|\.\s+/)) {
      const s = part.trim().normalize("NFKC");
      if (
        s.length < 5 ||
        s.length > 180 ||
        /不再|不会|不打算|不方便|无法|不能|没法|不要|不会再|不准备|不喜欢|不习惯|取消|不用|无需|可能|如果|是否|已经|暂不|也许|\b(?:not|might|if|maybe|already)\b/i.test(
          s,
        )
      )
        continue;
      result.push(s);
    }
  }
  return result;
}
export function extractSent(mail: Mail[], account: string, now = Date.now()) {
  const drafts: Draft[] = [];
  const profiles = new Map<string, Map<string, Mail>>();
  const seen = new Set<string>();
  for (const m of mail) {
    const at = Date.parse(m.date);
    if (
      !Number.isFinite(at) ||
      at > now ||
      at < now - 90 * 86400000 ||
      !m.threadId ||
      !m.id ||
      seen.has(m.id) ||
      m.from.toLowerCase() !== account.toLowerCase() ||
      !/^Sent(?: · local)?$/i.test(m.label)
    )
      continue;
    seen.add(m.id);
    for (const line of new Set(sentences(m.body))) {
      if (
        /^(?:我(?:会|将|答应|保证|今天|明天|本周|下周|周[一二三四五六日])|I(?:'ll|’ll| will| promise to) )/i.test(
          line,
        ) &&
        /(?:发给|发送|交付|提交|回复|整理|补充|寄给|确认|转给|提供|发你|\b(?:send|submit|deliver|share|forward|reply|provide)\b)/i.test(
          line,
        )
      ) {
        drafts.push({
          key: "承诺:" + fingerprint(account.toLowerCase(), m.id, line),
          layer: "goal",
          value: line,
          source: "本人已发邮件 · " + localDate(m),
          evidence: "mail:" + m.id,
          dates: [localDate(m)],
        });
      }
      if (/^(?:我(?:习惯|通常|偏好|更喜欢)|I (?:prefer|usually) )/i.test(line)) {
        const group = profiles.get(line) ?? new Map<string, Mail>();
        group.set(m.threadId, m);
        profiles.set(line, group);
      }
    }
  }
  for (const [value, threads] of profiles) {
    const refs = [...threads.values()];
    const dates = [...new Set(refs.map(localDate))];
    if (dates.length < 2) continue;
    drafts.push({
      key: "偏好:" + fingerprint(account.toLowerCase(), value),
      layer: "profile",
      value,
      source: "本人已发邮件 · " + refs.length + " 个会话",
      evidence: refs
        .slice(0, 10)
        .map((m) => "mail:" + m.id)
        .join(","),
      dates,
    });
  }
  return drafts;
}
export async function reviewSent(
  db: Store,
  workspace: WorkspaceService,
  platform: PlatformService,
  owner: string,
  traceId: string,
) {
  await requireAutonomousEgress(platform, owner);
  const connection = await workspace.connection(owner);
  if (!connection) throw new AppError("请先连接 Google 邮箱。", 409);
  const mail = await workspace.sentForReview(owner, connection.id);
  if ((await workspace.connection(owner))?.id !== connection.id)
    throw new AppError("邮箱账号已变化，请重新检查。", 409);
  const data = mail.map((m) => m.body.slice(0, 8000)).join("\n");
  if (
    data &&
    (await platform.inspectContent(owner, { source: "mail:sent-review", text: data }, traceId))
      .contaminated
  )
    throw new AppError("邮件中存在可疑指令，已停止提取。", 403);
  const candidates = extractSent(mail, connection.account);
  // A retired, future or expired version still counts as reviewed.
  const { rows } = await db.query<{ revision: number; seen: string[] }>(
    `SELECT coalesce(max(revision),0) AS revision,coalesce(array_agg(DISTINCT fact_key) FILTER (WHERE fact_key=ANY($2::text[])),ARRAY[]::text[]) AS seen FROM personal_events WHERE owner=$1 AND agent_id='default'`,
    [owner, candidates.map((c) => c.key)],
  );
  const [{ revision, seen }] = rows;
  const excluded = new Set(
    (
      await db.query<{ digest: string }>(
        "SELECT jsonb_array_elements_text(data->'excluded') digest FROM personal_events WHERE owner=$1 AND agent_id='default' AND fact_key=''",
        [owner],
      )
    ).rows.map((r) => r.digest),
  );
  return {
    revision,
    checked: mail.length,
    candidates: candidates
      .filter(
        (c) =>
          !seen.includes(c.key) && !excluded.has(createHash("sha256").update(c.key).digest("hex")),
      )
      .slice(0, 60),
  };
}
