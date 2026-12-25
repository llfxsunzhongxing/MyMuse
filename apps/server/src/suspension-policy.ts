import type { ProposalInput } from "../../../packages/domain/src/index.ts";
import { AppError } from "./errors.ts";
import type { Fact } from "./personal.ts";

const rules: [RegExp, RegExp][] = [
  [
    /腿.{0,3}(受伤|骨折|扭伤)|脚踝.{0,3}(扭伤|骨折)|医嘱.{0,4}休息|不能骑车|禁止剧烈运动|膝盖.{0,3}(受伤|扭伤)/,
    /骑行|骑车|骑自行车|单车|马拉松|跑步|登山|爬山/,
  ],
  [/驾照.{0,3}(被吊销|到期了|过期)|不能开车|暂停驾驶/, /开车|自驾|驾车|租车/],
  [/对花生过敏|花生过敏|不能吃花生/, /花生/],
  [/对海鲜过敏|海鲜过敏|不能吃海鲜/, /海鲜|螃蟹|龙虾|生蚝|虾仁/],
  [/交通.{0,6}(暂停报销|不再报销|不能报销)|暂停交通报销/, /交通报销|交通费报销|报销交通费/],
  [
    /打车.{0,4}(不再报销|不能报销|不给报销)|不再报销打车费/,
    /打车.{0,6}报销|报销.{0,5}打车|出租车.{0,4}报销/,
  ],
];
const uncertain =
  /如果|假如|可能|是否|[?？]|(?:没有|没|并未|未曾|未)(?:受伤|骨折|扭伤|过期|被吊销)|不过敏|没有花生过敏|没有海鲜过敏|并非不能|不是不能|康复|痊愈|恢复正常|已恢复|已经好了|朋友|同事|家人|他受伤|她受伤|我(?:爸|妈|哥|姐|弟|妹)|孩子|听说/;
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/\r?\n/g, "。")
    .replace(/[\s\u200b]/gu, "");
const cancelled =
  /已取消|取消|撤销|暂停|不再|不要|禁止|不能|不得|不骑|不跑|不开车|不吃|不含|无花生|避免|改为不|拒绝/;
function matches(activity: RegExp, text: string) {
  return normalize(text)
    .split(/[。!?！？；;，,]|但(?:是)?|然后|改为|改成/)
    .some((part) => activity.test(part) && !cancelled.test(part));
}
export function conflictMatcher(text: string) {
  const source = normalize(text);
  const active = uncertain.test(source)
    ? []
    : rules.filter(([condition]) => condition.test(source));
  return Object.assign((prior: string) => active.some(([, activity]) => matches(activity, prior)), {
    active: active.length > 0,
  });
}
export function incompatible(text: string, prior: string) {
  return conflictMatcher(text)(prior);
}

// Only enforce restrictions backed by a confirmed suspension. Suggestions never grant this authority.
export function suspensionPolicy(facts: Fact[]) {
  const index = new Map(facts.map((f) => [f.key, f]));
  const active: RegExp[] = [];
  for (const source of facts) {
    if (source.status !== "active" || source.blocked?.length || !source.suspends?.length) continue;
    const text = normalize(source.key + "：" + source.value);
    if (uncertain.test(text)) continue;
    for (const [condition, activity] of rules) {
      if (!condition.test(text)) continue;
      if (
        source.suspends.some((k) => {
          const target = index.get(k);
          return (
            target?.blocked?.includes(source.key) &&
            matches(activity, [target.key, target.value, target.nextStep].join(" "))
          );
        })
      )
        active.push(activity);
    }
  }
  const phrases = facts
    .filter(
      (f) =>
        f.blocked?.length &&
        f.status === "active" &&
        (f.layer === "goal" ||
          f.layer === "conclusion" ||
          f.blocked.some((k) => index.get(k)?.suspends?.includes(f.key))),
    )
    .flatMap((f) => [f.value, f.nextStep ?? ""])
    .map(normalize)
    .filter((s) => s.length >= 6 && !cancelled.test(s));
  if (!active.length && !phrases.length) return () => false;
  return (text: string) =>
    active.some((a) => matches(a, text)) ||
    normalize(text)
      .split(/[。!?！？；;，,]/)
      .some((part) => !cancelled.test(part) && phrases.some((p) => part.includes(p)));
}

export function checkSuspension(input: ProposalInput, blocked: (text: string) => boolean) {
  if (input.kind === "calendar.delete") return;
  const fields =
    input.kind === "email.send"
      ? [input.data.subject, input.data.body]
      : [input.data.title, input.data.description];
  if (fields.some((t) => t && blocked(t)))
    throw new AppError("委派内容与已暂停的个人安排冲突，请核对后重新准备。", 409);
}
