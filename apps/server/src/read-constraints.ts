// Only user-supplied constraints control evidence. Do not derive filters from
// embeddings, query expansion, remembered text, or a previous model reply.
import { literalLookup, readFragment } from "./memory-rank.ts";
import { directTerms } from "./pg-bounded.ts";
import { asksForMatches } from "./read-order.ts";

export function isoDay(year: string, month: string, date: string) {
  const iso = year + "-" + month.padStart(2, "0") + "-" + date.padStart(2, "0");
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString().slice(0, 10) === iso
    ? iso
    : undefined;
}

function readDays(input: string) {
  const days = new Set<string>();
  let invalid = false;
  // An incidental date in the body is not the effective day. Preserve
  // prompts such as "查询2026年2月3日当天关于订单的记录".
  const stripped = input.replace(
    /(?:(生效日期?|起效日期?|记录日期)\s*(?:(?:为|是|:)\s*)?)?(?<![\d-])(\d{4})(?:-(\d{1,2})-(\d{1,2})|年(\d{1,2})月(\d{1,2})日)(?!\d)(?:\s*(当天|当日|那天|这一天|生效的?|的?(?:前一天|后一天|次日|翌日|[前后]第\d{1,3}天)(?=\s*(?:关于|有关|生效|起效|的记录|的安排|的那条))))?/gu,
    (whole, field, year, m, d, cnMonth, cnDate, when) => {
      if (!field && !when) return whole;
      const day = isoDay(year, m ?? cnMonth, d ?? cnDate);
      if (!day) invalid = true;
      else if (when && /前|后|次日|翌日/u.test(when)) {
        // Resolve only an explicit point, never an interval or a date
        // embedded in quoted evidence. UTC avoids local DST boundaries.
        const magnitude = Number(when.match(/\d+/u)?.[0] ?? 1);
        const date = new Date(
          Date.parse(day) + (when.includes("前") ? -1 : 1) * magnitude * 86400000,
        );
        if (!magnitude || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) invalid = true;
        else days.add(date.toISOString().slice(0, 10));
      } else days.add(day);
      return " ";
    },
  );
  return {
    day: days.size === 1 && !invalid ? [...days][0] : undefined,
    invalid: invalid || days.size > 1,
    stripped,
  };
}

// A date applied to the record is already enforced on valid_from. Ranking
// "当天关于 X 的记录是什么" by dates printed in the body (or the word
// "当天") can favour an incidental footnote over the requested subject.
// Strip only recognized request framing. A second date, a name, amount,
// place or restriction in the remaining question stays a real search clue.
export function datedDetail(text: string, day?: string, topic?: string) {
  if (!day || !topic) return;
  const raw = text.normalize("NFKC").toLowerCase();
  const dates = readDays(raw);
  if (dates.invalid || dates.day !== day) return;
  const subject = topic.normalize("NFKC").toLowerCase();
  const start = dates.stripped.indexOf(subject);
  if (start < 0) return;
  const intro = dates.stripped.slice(0, start).replace(/\s+/gu, "");
  if (
    !/^(?:(?:请|请问|帮我|我想|查找|查询|核对|看看|确认|检索|找出|关于|有关|在|的)|[,。:])*$/.test(
      intro,
    )
  )
    return;
  return dates.stripped
    .slice(start + subject.length)
    .replace(/^\s*的?(?:那条|所有|相关|当前)?(?:记录|安排|信息)\s*/u, "")
    .replace(/^[,，、。:：;；\s]+/u, "")
    .replace(
      /^(?:(?:具体)?(?:内容)?(?:是什么|有什么|有哪些|写了什么|提到什么|说了什么|是什么内容)?(?:呢|吗)?)[?？。!！\s]*$/u,
      "",
    )
    .trim();
}

// The scoped index has no privacy classification. A private/foreign request
// must not silently become a lookup for a public item with a matching ID.
// Authorization is still enforced independently in the scope joins.
function unsupportedScope(intent: string) {
  return /(?:私人|私密|机密|保密|仅自己可见|仅本人可见|非公开)(?:的)?\s*(?:记录|笔记|资料|信息|档案|安排|记忆|文档|内容|日程)|(?:其他|其它|另一(?:个|位)?|别的|别位|别家|跨)\s*(?:用户|账户|账号|租户|智能体|代理|Agent)|(?:别人|他人|别人的账号)的(?:记录|记忆|资料|信息|日程)/iu.test(
    intent,
  );
}

export function queryConstraints(text: string) {
  const literal = readFragment(text);
  const intent = (literal?.intent ?? text.replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, " ")).normalize(
    "NFKC",
  );
  const ids = [...new Set(directTerms(text))];
  const { day, invalid, stripped: input } = readDays(intent);
  const issue = unsupportedScope(intent) ? "scope" : invalid ? "date" : undefined;
  const numbered = input.match(
    /(?:机构|公司|联系人|客户|用户|项目|组织|订单|工单|账号|行程|团队|仓库|会议室)\s*[-#]?\s*\d{3,}(?![\d年月日点分时元])/u,
  )?.[0];
  const dependencies =
    /(?:依赖(?:的|哪些|谁|什么)|前置条件|上游(?:记录|依据|事实|依赖)|前提条件)/u.test(input);
  const subject = (
    input.match(
      /(?:关于|有关)\s*([^,。;?!]{1,40}?)\s*的(?:那条|所有|相关|私人|当前)?(?:记录|安排|信息|依赖|前提|前置条件)/u,
    )?.[1] ??
    input.match(
      /(?:查找|查询|检索|找出|核对|确认)\s*([^,。;?!]{1,40}?)\s*的(?:那条|所有|相关|私人|当前)?(?:记录|安排|信息|依赖|前提|前置条件)/u,
    )?.[1] ??
    input.match(
      /(?:^|[,。])\s*([^。;,?!]{1,32}?)\s*(?:所依赖|依赖|的(?:前置条件|上游|依赖))/u,
    )?.[1] ??
    input.match(
      /(?:^|[,。])\s*(?:请)?把\s*([^,。;?!]{1,32}?)\s*相关的(?:信息|记录|安排|资料)/u,
    )?.[1] ??
    input.match(/(?:记过|记录过)\s*(.{1,28}?)的(?:安排|信息|记录)/u)?.[1] ??
    (literal ? input.match(/(?:同样是|同名的|同为)\s*([^,。;?!]{1,32}?)\s*[,。]/u)?.[1] : undefined)
  )
    ?.trim()
    .replace(/^(?:(?:请)?(?:查询|查找|检索|查看|找出|确认|核对)|我之前记过)\s*/u, "");
  // Removing the quoted text can leave "找出与相关的记录". Neither
  // the preposition nor 相关 is an additional subject constraint.
  const topic =
    !(literal && asksForMatches(literal.intent)) &&
    subject &&
    !/(?:编号|代码|对应|邮箱|「|」|“|”|原文|这条|那条|当天|相关的|引用|包含|提到|所有|哪些|我自己|之前|帮我|最近|今天|最新|上周|上个月|本周|本月|查询|查找|检索|找出|核对|确认|依赖|上游|前置条件)/u.test(
      subject,
    ) &&
    !directTerms(subject).length &&
    !/^(?:我|本人|我的|相关|现在|需要|之前|这个|那个|当前|和|与|有关)$/u.test(subject)
      ? subject
      : undefined;
  return { ids, numbered, day, topic, dependencies, issue };
}

// A number assigned to a record and a reference pasted into its text
// serve different lookups. Only an explicit field constraint is binding.
export function requestedBusinessId(text: string) {
  const intent = (readFragment(text)?.intent ?? text).normalize("NFKC").toLowerCase();
  const ids = [
    ...intent.matchAll(
      /(?:业务编号|记录编号|单号|编号|业务id)\s*(?:为|是|:|#)?\s*([a-z]{2}-\d{4}-\d{5})\b/gu,
    ),
  ];
  if (ids.length !== 1) return;
  const match = ids[0];
  if (/提(?:到|及)|引用|包含|出现|涉及|正文|关联|参考/u.test(intent.slice(0, match.index))) return;
  if (
    /被.{0,12}引用|出现在|在哪些.{0,12}(?:正文|记录|提过)/u.test(
      intent.slice(match.index + match[0].length),
    )
  )
    return;
  return match[1];
}

export type ReadFilters = { key?: string; businessId?: string; day?: string; quote?: string };
export function readConstraints(text: string, extra: ReadFilters = {}) {
  const parsed = queryConstraints(text);
  const requested = requestedBusinessId(text);
  const day = extra.day ?? parsed.day;
  const businessId = extra.businessId?.toLowerCase() ?? requested;
  const fragment =
    extra.quote === undefined ? undefined : literalLookup("查找「" + extra.quote + "」对应的原文");
  const literals = [readFragment(text), fragment].filter((f): f is NonNullable<typeof f> =>
    Boolean(f),
  );
  const conflict =
    (parsed.day && extra.day && parsed.day !== extra.day) ||
    (extra.businessId && requested && businessId !== requested) ||
    (extra.quote !== undefined && !fragment);
  const ids = [
    ...new Set([
      ...parsed.ids,
      ...directTerms(extra.businessId ?? ""),
      ...directTerms(extra.quote ?? ""),
    ]),
  ];
  return {
    ...parsed,
    issue: parsed.issue ?? (conflict ? "conflict" : undefined),
    ids,
    businessId,
    day,
    detail:
      !extra.key && !parsed.dependencies && !parsed.numbered && !ids.length && !literals.length
        ? datedDetail(text, day, parsed.topic)
        : undefined,
    literals,
    key: extra.key,
  };
}
