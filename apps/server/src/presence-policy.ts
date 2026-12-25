import type { ProposalInput } from "../../../packages/domain/src/index.ts";
import { AppError } from "./errors.ts";
import type { Fact } from "./personal.ts";

// Only compare an explicitly dated, single interval or point, to the hour.
// A missing end is a point, not a one-hour reservation. Endpoints are open
// on the right. A word such as "地点" is not another clock reading.
const clock =
  /(今天|明天|后天|今晚|明晚|后晚)(上午|下午|晚上)?([零一二两三四五六七八九十\d]{1,3})点(?:(?:到|至)([零一二两三四五六七八九十\d]{1,3})点)?/gu;
const hourMark = /[零一二两三四五六七八九十\d]点/gu;
const offset = (d: string) => "今明后".indexOf(d[0]);
function clockTime(text: string) {
  const slots = Array.from(text.matchAll(clock));
  if (slots.length !== 1) return;
  const m = slots[0];
  if (
    /^(?:半|[零一二两三四五六七八九十\d]|到|至|之前|之后|前|后|起|左右|多|过|[~～\-—])/u.test(
      text.slice(m.index + m[0].length),
    )
  )
    return;
  if ((text.match(hourMark) ?? []).length !== (m[4] ? 2 : 1)) return;
  if (
    /(?:昨天|今天|明天|后天|今晚|明晚|后晚)/u.test(
      text.slice(0, m.index) + text.slice(m.index + m[0].length),
    )
  )
    return;
  const [, day, period, start, end] = m;
  const hour = (s: string) => {
    const n = /^\d+$/.test(s)
      ? Number(s)
      : "零 一 二 三 四 五 六 七 八 九 十 十一 十二".split(" ").indexOf(s.replace("两", "二"));
    if (n < 0 || n > 23) return NaN;
    if (day.endsWith("晚") || period === "下午" || period === "晚上")
      return n >= 1 && n <= 11 ? n + 12 : NaN;
    return (period === "上午" ? n > 11 : n < 12) ? NaN : n;
  };
  const a = hour(start),
    b = end ? hour(end) : a;
  if (!Number.isFinite(a) || !Number.isFinite(b) || (end && a >= b)) return;
  return { day: offset(day), a, b };
}
export function sharedHours(observation: string, plan: string) {
  const a = clockTime(observation),
    b = clockTime(plan);
  if (!a || !b || a.day !== b.day || a.a === a.b || b.a === b.b) return;
  return Math.max(0, Math.min(a.b, b.b) - Math.max(a.a, b.a));
}

const tentative =
  /可能|预计|大概|如果|是否|能否|取消|撤销|不再|解除|改为|改由|不需要|不去|不会|不打算|不到|不想|决定不|不要求|非必须|不用|无须|无需|没有|并非|不必|不参加|不亲自|不现场|不在|或者|还是|尚未|听说|拟定|待定|(?:原来|之前|曾经|原本)|[?？]/u;
const assigned =
  /(?:必须|务必|需要|须由)(?:由)?(?:本人|我)(?:亲自)?在([\p{L}\p{N}·-]{2,30}?)(?:全程|从头|一直|持续)/u;
const distant =
  /(?:^|[。；！\n，])([\p{L}\p{N}·-]{2,30}?)(?:在|位于)(?:另一个城市|另一座城市|外地|异地|另一城市|外省)(?:[。；！\n，]|$)/gu;
const delegated = /(?:请|让|委托|安排)[\p{L}\p{N}·]{1,32}?(?:代我|替我|帮我|代表我)/u;
const personal = /^(?:请)?(?:本人|我)(?:会|要|将在|将|在|承诺|确定|打算)?(?:今|明|后)/u;
const physical = /(?:当面|亲自|到场|签到|现场|面签|线下|实地|到店|报到)/u;
const remote = /(?:在线|线上|电话|远程|视频|委托|互联网上|代办|路过|寄送|无需本人)/u;

// Hints explain the conflict. Only confirmed, person-specific, simultaneous
// physical attendance at explicitly different locations can veto an action.
export function comparePresence(observation: string, plan: string, dayDelta = 0) {
  if (tentative.test(observation) || tentative.test(plan)) return;
  const sites = Array.from(observation.matchAll(new RegExp(assigned, "gu")));
  if (sites.length !== 1) return;
  const venue = sites[0][1];
  const a = clockTime(observation),
    p = clockTime(plan);
  if (!a || !p || a.a === a.b || a.day !== p.day + dayDelta) return;
  const overlaps = p.a === p.b ? p.a >= a.a && p.a < a.b : p.a < a.b && p.b > a.a;
  if (!overlaps) return;
  const range = { start: a.a, end: a.b, at: p.a, venue };
  if (delegated.test(plan) && !/(?:我也|我还|本人|和我|陪同|我将|我会)/u.test(plan))
    return { ...range, relation: "delegated" as const };
  if (!personal.test(plan) || remote.test(plan) || !physical.test(plan)) return;
  const other = Array.from(observation.matchAll(distant))
    .map((m) => m[1])
    .filter((s) => s !== venue && !s.includes(venue) && !venue.includes(s));
  const atBoundSite = plan.includes("在" + venue) || plan.includes("到" + venue);
  const distinct = other.find((s) =>
    ["在", "去", "到", "前往"].some((prefix) => plan.includes(prefix + s)),
  );
  if (distinct && !atBoundSite)
    return { ...range, other: distinct, relation: "simultaneousSites" as const };
  if (!distinct && atBoundSite) return { ...range, relation: "sameSite" as const };
}

// Compute a calendar-day difference, not a 24-hour offset across DST.
function dayNumber(ts: string, fmt: Intl.DateTimeFormat) {
  const fields = fmt.formatToParts(new Date(ts));
  const number = (t: string) => Number(fields.find((x) => x.type === t)?.value);
  return Date.UTC(number("year"), number("month") - 1, number("day")) / 86400000;
}
export function checkPresence(
  input: ProposalInput,
  facts: Fact[],
  at: string,
  zone = process.env.MYMUSE_TIME_ZONE || "Asia/Shanghai",
) {
  if (input.kind === "calendar.delete") return;
  const fields =
    input.kind === "email.send"
      ? [input.data.subject, input.data.body]
      : [input.data.title, input.data.description];
  const plans = fields
    .flatMap((v) =>
      v
        ? v
            .normalize("NFKC")
            .replace(/[\u200b \t]/gu, "")
            .split(/[。；;！!\r\n]+/u)
        : [],
    )
    .filter((v) => v.length <= 600 && physical.test(v) && personal.test(v));
  if (!plans.length) return;
  let calendar: Intl.DateTimeFormat | undefined;
  for (const f of facts) {
    if (f.status !== "active" || f.layer !== "fact" || f.blocked?.length || !assigned.test(f.value))
      continue;
    calendar ??= new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const delta = dayNumber(at, calendar) - dayNumber(f.known, calendar);
    if (delta < 0 || delta > 2) continue;
    if (plans.some((p) => comparePresence(f.value, p, delta)?.relation === "simultaneousSites"))
      throw new AppError("同一时段已有必须本人到场的异地安排，请确认时间、地点或代办人。", 409);
  }
}
