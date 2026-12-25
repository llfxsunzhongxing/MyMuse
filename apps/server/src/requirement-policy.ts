import type { ProposalInput } from "../../../packages/domain/src/index.ts";
import { AppError } from "./errors.ts";
import type { Fact } from "./personal.ts";

// What is accepted, which variants exist, and what the user actually has
// are separate facts. An unresolved attribute may stop automatic clearance.
// Matching this rule cannot authorize an action or manufacture a conflict.
export function unresolvedRequirement(rule: string, plan: string) {
  if (
    /(?:如果|计划|拟定|尚未|预计|可能|并未|并非|不再限制|恢复使用|可继续|仍然有效|撤回通知|例外|听说|取消限制)/u.test(
      rule,
    ) ||
    /(?:无需|不用|不再|不去|已经核实|已经确认|不使用|不凭|不拿|放弃|取消|询问|咨询|先核实|先确认|核实后|确认后|再决定|等确认|无法使用)/u.test(
      plan,
    ) ||
    !/(?:凭|带|持|出示|使用|拿|刷|递交|提交)/u.test(plan)
  )
    return;
  const limits = [
    ...rule.matchAll(
      /(?:^|[。；！\n])([\p{L}\p{N}·-]{2,30}?)(?:已经|现已|已)?(?:撤销|注销|废止|停用|作废|禁用|不再使用|停止接受|收回)([\p{L}\p{N}·-]{2,24})[，,；;。][\p{L}\p{N}·-]{0,10}?(?:只|仅)(?:认证|承认|接受|认可|允许|能用|能使用|能凭|能持|认|收)([\p{L}\p{N}·-]{2,20})(?=[。；，,！\n]|$)/gu,
    ),
  ];
  if (limits.length !== 1) return;
  const [span, scope, old, required] = limits[0];
  if (
    old === required ||
    /或|和|及|与|除|但|临时|也可/u.test(required) ||
    !["去", "到", "往", "进", "在", "由", "向", "入", "过"].some((p) => plan.includes(p + scope))
  )
    return;
  const pending =
    /(?:是不是|是否为|是否是|能否算作|属于不属于|是否属于|有没有带|是否带了|有无)([\p{L}\p{N}·-]{2,20}?)(?:还|尚|仍)?(?:没(?:有)?|未(?:能)?|不)(?:核实|弄清|确认|弄清楚|确定|清楚|查明|查清|核对|知道|认定)(?=[。；，,！!?？\n]|$)/u.exec(
      plan,
    );
  if (pending?.[1] !== required) return;
  return { scope, required, restriction: span.replace(/^[。；！\n]/u, ""), unverified: pending[0] };
}

export function applicableClause(rule: string, plan: string) {
  const m =
    /(?:按|以)(出票日|开票日|申请日|出发日|签收日|生效日|登记日|付款日|受理日|入住日|下单日)(?:为准|来判断|判断|计)?[，,：:]\s*(\d{4}-\d{2}-\d{2})(?:以|之)?前(?!后)([^。！？\d]{1,80}?)[，,；;](?:从|自)\2(?:开始|起)([^。！？；;]{1,80})(?=[。！？；;]|$)/u.exec(
      rule,
    );
  if (
    !m ||
    /如果|拟定|草案|计划|尚未|并非|暂定|尚不确定|待确认|除非/u.test(rule) ||
    (rule.match(/\d{4}-\d{2}-\d{2}/gu) ?? []).length !== 2 ||
    (plan.match(/\d{4}-\d{2}-\d{2}/gu) ?? []).length !== 1 ||
    /或|可能|尚未|未定|左右|大约|以前|之前|之后|以后|如果|是否|前后|连续|截至|大概|变更|推迟|提前|待定|不确定|开始|并非|不是|月底|号之前|到期/u.test(
      plan,
    )
  )
    return;
  const basis = m[1],
    boundary = m[2];
  const selected =
    /(出票日|开票日|申请日|出发日|签收日|生效日|登记日|付款日|受理日|入住日|下单日)(?:为|是|在)?(\d{4}-\d{2}-\d{2})(?![0-9前后至])/u.exec(
      plan,
    );
  if (
    !selected ||
    selected[1] !== basis ||
    plan.split(basis).length !== 2 ||
    ![boundary, selected[2]].every(validDay)
  )
    return;
  const before = selected[2] < boundary;
  return {
    position: before ? "beforeChange" : "onOrAfterChange",
    basis,
    day: selected[2],
    applies: before ? m[3] : m[4],
  };
}
export function validDay(v: string) {
  const day = new Date(v + "T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === v;
}

// A static limit is useful only when the plan commits to one value, one
// provider and one item. Never infer a commitment from a maximum, an
// adjustable quantity, or a proposed alternative in an observation.
function countValue(token: string) {
  if (/^[1-9]\d{0,3}$/u.test(token)) return Number(token);
  const digits = "零一二三四五六七八九";
  const n = token.replace("两", "二");
  if (/^[一二三四五六七八九]$/u.test(n)) return digits.indexOf(n);
  const m = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(n);
  if (m) return (m[1] ? digits.indexOf(m[1]) : 1) * 10 + (m[2] ? digits.indexOf(m[2]) : 0);
}

function bookingBoundary(rule: string, plan: string) {
  if (
    !/(?:不另|不|免|不做|不进行|跳过)预约/u.test(plan) ||
    /不要|不准|不想|未经|不能|不许|不得|不允许|已预约|已经预约|先预约|预约后|不免预约|不要免预约|不能免预约|不可免预约|不再免预约|不允许免预约|不能不预约|不是不预约|不一定|至多|至少|大约|不超过|以内|以上|不足|调整|减少|最多|少于|左右|以下|只要|分批|分别|拆单|每批/u.test(
      plan,
    )
  )
    return;
  const rules = [
    ...rule.matchAll(
      /(?:^|[。；！\n])([\p{L}\p{N}·-]{2,28}?)提供([\p{L}\p{N}·-]{1,20}?)的([\p{L}\p{N}·-]{2,20}?)服务[，,：:]超过([0-9一二两三四五六七八九十]{1,4})(件|份|个|本|套|箱|台|人|张)(?:时)?(?:必须|需|需要)预约(?=[，,。；！;\n]|$)/gu,
    ),
  ];
  if (rules.length !== 1) return;
  const [span, provider, item, service, limit, unit] = rules[0];
  if (
    !plan.includes(provider + "的" + service + "服务") &&
    !plan.includes(provider + service + "服务")
  )
    return;
  if (
    !plan.includes(item) ||
    !sameScope(plan, provider, service) ||
    /多种|除非|另有|优先|分批|不限制|可豁免|特批|临时取消|取消预约|免除限制/u.test(rule)
  )
    return;
  const counts = [
    ...plan.matchAll(
      /([0-9一二两三四五六七八九十百千万零点.到至-]+)(件|份|个|本|套|箱|台|人|张)/gu,
    ),
  ];
  if (counts.length !== 1 || counts[0][2] !== unit) return;
  const quantity = countValue(counts[0][1]);
  const bound = countValue(limit);
  if (!quantity || !bound || quantity <= bound || !plan.includes(counts[0][0] + item)) return;
  const suffix = plan.split(counts[0][0] + item)[1];
  if (suffix && !/^(?:[，,]|走|用|从|免预约|不预约|交给|直接|通过)/u.test(suffix)) return;
  return span.replace(/^[。；！\n]/u, "");
}

// A suffix match such as "西湖站" inside "新西湖站" cannot bind a policy.
function sameScope(plan: string, name: string, service?: string) {
  const i = plan.indexOf(name);
  return (
    i >= 0 &&
    i === plan.lastIndexOf(name) &&
    (i === 0 ||
      /(?:给|向|用|为|在|到|去|走|从|办理|支付|处理|报销|结算|退票|退款|拒报|这笔|[，,：:])$/u.test(
        plan.slice(0, i),
      )) &&
    ((!!service && plan.slice(i + name.length).startsWith(service + "服务")) ||
      /^(?:的|这笔|该笔|申请日|开票日|付款日|登记日|[，,：:]|$)/u.test(plan.slice(i + name.length)))
  );
}

function settlementBoundary(rule: string, plan: string) {
  if (
    !/(?:报销|结算|退款|退票)/u.test(plan) ||
    /不要|可能|不打算|取消|不再|不予|不要|不能|无需|拒绝|不做|退回|不退|暂停|撤销|禁止|是否|确认|审核|核对|判断|记录|核实|申请报销|尚未|还没|拒报|不报|不结|不办理|不处理|免于/u.test(
      plan,
    )
  )
    return;
  const clause = applicableClause(rule, plan);
  if (!clause) return;
  const denied =
    /^(?:不予|禁止|不得|不允许|不准|不可|不能)(报销|结算|退款|退票)(?:[，,](?:提交时间|操作时间|办理时间|提交日期)不影响)?$/u.exec(
      clause.applies,
    );
  if (!denied || plan.split(denied[1]).length !== 2) return;
  const context =
    /(?:^|[。；！\n])([\p{L}\p{N}·-]{2,28}?)(?:这次|本次|现已|已)?(?:追溯调整|调整|更新|修订|变更)([\p{L}\p{N}·-]{2,18}?)(?:的?规则|的?政策)?[。；，,](?=按|以)/u.exec(
      rule,
    );
  if (!context || !sameScope(plan, context[1])) return;
  const itemParts = plan.split(context[2]);
  if (
    itemParts.length !== 2 ||
    !/(?:的|这笔|该笔|[，,])$/u.test(itemParts[0]) ||
    (itemParts[1] && itemParts[1] !== denied[1] && !/^[，,]/u.test(itemParts[1]))
  )
    return;
  if (!plan.startsWith(denied[1]) && !plan.endsWith(denied[1])) return;
  const start = context.index + context[0].length;
  const match = rule.slice(start).split(/[。；！\n]/u)[0];
  if (!match.includes(clause.applies) || match.length > 120) return;
  return match;
}

// Return only continuous source excerpts, never a synthetic citation.
// Falling outside a recognized restriction does not authorize execution.
export function explicitRestriction(rule: string, value: string) {
  const plan = value.trim().replace(/[。！!]+$/u, "");
  if (
    plan.length < 2 ||
    plan.length > 120 ||
    /如果|拟定|草案|尚未生效|计划|暂定|可能|仅供参考|假设|并未|并非|尚不确定|待确认|撤回|撤销|作废|取消限制|停止执行|不再适用|已废止|例外|听说|除外|但是|除非|但若/u.test(
      rule,
    ) ||
    /[。；;！!?？\n「」“”"]|如果|假设|引用|例如|询问|咨询|提醒|讨论|说明|告知|改为|改成|未定|核实|查明|讲解|选项|是否|还没|待定|还是|或者|或|不确定|选择|已经|并非|不是|再决定|不必|暂缓|不去|不再|放弃|取消|撤回|禁止|拒绝|假如|能否|可否|别用|不用|不使用|不用去|能不能|不可以|得到批准|要求他人|申请豁免|整改|改为|并且|以及|然后|另外|同时/u.test(
      plan,
    )
  )
    return;
  const observation = settlementBoundary(rule, plan) ?? bookingBoundary(rule, plan);
  if (observation && rule.includes(observation) && observation.length <= 120)
    return { observation, prior: plan };
}

// Only a commitment to that source's own inventory can turn a shortage
// into conclusive evidence. Storage details are independent. A request for
// a referral, a return, or a choice between providers is not a commitment.
export function ownStockRestriction(rule: string, value: string) {
  if (
    !rule.includes("全部借出") ||
    rule.length > 1200 ||
    value.length > 120 ||
    /尚未|预计|未必|听说|如果|可能|曾经|归还|还回|补货|恢复|新增|预留|取消|撤回|撤销|例外|转借|调拨|假设|重新开放|已还|返还|不确定|已到货/u.test(
      rule,
    )
  )
    return;
  const matches = [
    ...rule.matchAll(
      /(?:^|[。；！\n])([\p{L}\p{N}·-]{2,28})的([\p{L}\p{N}·-]{2,22}?)(?:已|已经)?全部借出(?=[，,。；;！\n]|$)/gu,
    ),
  ];
  if (matches.length !== 1) return;
  const [span, source, item] = matches[0];
  if (rule.split(source).length !== 2) return;
  const plan = value.trim().replace(/[。！!]+$/u, "");
  const [action, detail, ...more] = plan.split(/[，,]/u);
  if (
    more.length ||
    (detail !== undefined &&
      !/^(?:放进|放在|装进|装入|装在|用)?(?:哪个|哪种|什么|哪个型号的)?(?:袋子?|盒子?|箱子?|包装袋?)(?:还没决定|未定|待定|待确认|还没想好|尚未确定|还没选好|包好|装好)$/u.test(
        detail,
      ))
  )
    return;
  const halves = action.split(source);
  if (
    halves.length !== 2 ||
    !/^(?:我|本人|(?:请|让|委托|安排|拜托)[\p{Script=Han}·]{1,8})?(?:去|到|在|向|从)$/u.test(
      halves[0],
    ) ||
    /不|没|别|无|未|问|换|咨询|询问|提醒|取消|放弃|如果|拒绝|是否|打听|还是|改|或|之后|先等|若|禁止|核实|何时|假设/u.test(
      halves[0],
    )
  )
    return;
  const tail = halves[1];
  if (!tail.endsWith(item)) return;
  const verb = tail.slice(0, -item.length);
  if (
    !/^(?:(?:从|用)(?:其|他们|该处|该店|该馆|本店|本馆|自有)(?:的)?库存(?:里|中)?借用?|借用?(?:一件|一份|一个|一台|一本|一套)?(?:他们|该店|该馆|该处|其)(?:自己|自有)的)$/u.test(
      verb,
    )
  )
    return;
  return { observation: span.replace(/^[。；！\n]/u, ""), prior: action };
}

export function checkRequirement(input: ProposalInput, facts: Fact[]) {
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
    .filter(
      (v) =>
        v.length <= 600 &&
        /是否|是不是|能否|有没有|有无|属于不属于|借|预约|报销|结算|退款|退票/u.test(v),
    );
  if (!plans.length) return;
  for (const f of facts) {
    if (f.status !== "active" || f.layer !== "fact" || f.blocked?.length) continue;
    if (plans.some((p) => ownStockRestriction(f.value, p)))
      throw new AppError("指定来源的库存已全部借出，请先核实可借数量。", 409);
    if (plans.some((p) => explicitRestriction(f.value, p)))
      throw new AppError("行动违反当前日期或数量限制，请核对适用条款。", 409);
    if (plans.some((p) => unresolvedRequirement(f.value, p)))
      throw new AppError("行动所需的凭证或材料尚未核实，请确认实际持有的版本。", 409);
  }
}
