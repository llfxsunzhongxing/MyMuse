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
  // Every offered split is over the limit. Retain both quotations and
  // distinguish this from a choice that might still be feasible.
  if (
    /趟|一次/u.test(plan) &&
    plan.length <= 120 &&
    rule.length <= 120 &&
    !/尚未生效|仅供参考|已废止|假设|听说|作废|停止执行|撤回|草案|未确定|预计|尚未确认|不适用/u.test(
      rule,
    ) &&
    !/[。；;！!?？\n「」“”"]|引用|咨询|不要|取消|放弃|不再|最后选|已确定|已确认/u.test(plan)
  ) {
    if (tripComparison(rule, plan) === "exceeds") return { observation: rule, prior: plan };
    const pieces = plan.split(/[,，]/u);
    if (pieces.length === 2 && compareTrips(rule, pieces[0], pieces[1]) === "impossible")
      return { observation: rule, prior: plan };
  }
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

// An instruction may still lack a binding value even after the note has
// changed. Only require clarification when BOTH the work and its scope
// match. These checks never approve a plan or mark the source as revoked.
const pendingValue =
  /(?:待(?:定|核实|确认|决定|选择|商定|敲定)|(?:尚|还)?(?:未|没(?:有)?)(?:定|确定|核实|决定|敲定|选定|说好|确认|选好|明确)|还在(?:讨论|商量|协商))/u;
function sameWork(plan: string, scope: string, work: string) {
  const [before, after, ...rest] = plan.split(scope);
  if (
    after === undefined ||
    rest.length ||
    (before && !/(?:为|把|在|去|给|交给|替|帮|由|关于|向|到|让|[，,：:])$/u.test(before))
  )
    return false;
  return [
    work,
    "的" + work,
    "进行" + work,
    "办理" + work,
    "安排" + work,
    "的" + work + "安排",
  ].some(
    (v) =>
      after.startsWith(v) &&
      /^(?:[，,。！；;]|$|写进|写入|加到|加入|列入|排进|排入|事项|安排|计划|任务|打算|准备|预计|要|需要|的)/u.test(
        after.slice(v.length),
      ),
  );
}

// One capacity on one carrier. Quantities are useful only with the
// matching cargo and unit; neither the number of runs nor the total on
// the order is a per-trip load.
export function tripLimit(rule: string) {
  if (
    !rule.includes("趟") ||
    /(?:如果|可能|额外|除非|例外|原来|已取消|撤销|不再|调高|下调|增加|特批|原本|暂定|改为|恢复|[?？])/u.test(
      rule,
    )
  )
    return;
  const limits = [
    ...rule.matchAll(
      /(?:^|[。；;！!\n])([\p{L}\p{N}·-]{2,30}?)(?:唯一)?的([\p{L}·]{2,12})(?:只能|需要|必须)分趟运(?:送)?([\p{L}\p{N}·-]{1,20})[，,]每趟(?:上限|最多|不超过)([1-9]\d{0,3})(个|件|份|箱|台|本|套)(?=[。；;！!\n]|$)/gu,
    ),
  ];
  if (limits.length !== 1) return;
  const [, provider, vehicle, cargo, max, unit] = limits[0];
  const runs = rule.match(
    /(?:今天|当天|每日|每天)(?:能|可以|最多)?(?:跑|运送)([一二两三四五六七八九十\d]{1,3})趟/u,
  );
  return {
    service: provider + "的" + vehicle,
    cargo,
    unit,
    maximumPerTrip: Number(max),
    available: runs ? countValue(runs[1]) : undefined,
  };
}

// The same parser feeds descriptive model hints and the much narrower
// deterministic check. It does not infer a distribution from a total.
export function scheduledLoad(plan: string, limit: ReturnType<typeof tripLimit>) {
  if (!limit) return;
  const { service, cargo, maximumPerTrip, unit } = limit;
  if (!plan.startsWith(service)) return;
  const perTrip =
    /^(?:跑|分)([1-9]\d?|[一二两三四五六七八九十])趟[，,](?:各|每趟)(?:运|带|装|运送)([1-9]\d{0,3})(个|件|份|箱|台|本|套)([\p{L}\p{N}·-]{1,20})[。！]?$/u.exec(
      plan.slice(service.length),
    );
  if (!perTrip || perTrip[3] !== unit || perTrip[4] !== cargo) return;
  return {
    service,
    cargo,
    unit,
    trips: perTrip[1],
    perTrip: Number(perTrip[2]),
    maximumPerTrip,
  };
}

// A bare receipt or a verification preface does not add a condition.
// Do not skip arbitrary text, even when the next sentence looks complete.
function operationNotice(rule: string) {
  const raw = rule.trim();
  const lead = /^([^。:：\n]{2,20})[。:：]\s*/u.exec(raw);
  return lead &&
    (/^(?:(?:刚才|现场|当天|最新)的)?(?:书面|正式)?(?:记录|说明|通知|公告)如下$/u.test(lead[1]) ||
      /^(?:(?:我|这次|这是)?(?:已经|已)?(?:向(?:本人|当班人员|负责人|值班员|经办人|当值的人))?(?:核实|确认)(?:过)?(?:的|了)?|(?:我|刚)?(?:拿到|收到)了?(?:正式|盖章|签字)(?:文件|版|通知)|收到通知|(?:负责人|经办人|值班员)(?:亲口|当面)?(?:确认|通知我|告诉我))$/u.test(
        lead[1],
      ))
    ? raw.slice(lead[0].length)
    : raw;
}

// Resolve only two complete clauses: one scoped vehicle/load rule and
// its explicit daily capacity. Additional restrictions remain with the
// ordinary judgment and approval checks, even when the arithmetic fits.
export function tripComparison(rule: string, plan: string) {
  if (!rule.includes("趟") || !/趟|一次/u.test(plan) || rule.length > 120 || plan.length > 120)
    return;
  const body = operationNotice(rule);
  const [capacity, daily, ...extra] = body.replace(/[。！!]$/u, "").split(/[。；;！!\n]/u);
  if (
    extra.length ||
    !capacity ||
    !daily ||
    !/^(?:今天|当天|每日|每天)(?:能|可以|最多)?(?:跑|运送)[一二两三四五六七八九十\d]{1,3}趟$/u.test(
      daily,
    ) ||
    /如果|禁止|不能|不准|例外|明天|昨天|以前|据说|尚未|未确认|作废|撤回|取消|假设|草案|不生效|未生效|停止|曾经|改为|备选|仅供参考|限定|临时|或|待定|[?？]/u.test(
      body,
    )
  )
    return;
  const limit = tripLimit(body);
  if (!limit?.available) return;
  const request = plan.trim().replace(/[。！!]$/u, "");
  const assignment = scheduledLoad(request, limit);
  let runs: number | undefined, quantity: number;
  if (assignment) {
    runs = countValue(assignment.trips);
    quantity = assignment.perTrip;
  } else {
    // Accept a single explicit trip only when the service and load
    // completely account for both sides of the instruction.
    const [prefix, suffix, ...rest] = request.split(limit.service);
    if (suffix === undefined || rest.length) return;
    const load = /^(?:要|请|准备)?(?:用|使用|安排|让)$/u.test(prefix)
      ? /^(?:一次|一趟|单趟)(?:运送|运走|装载|运输|运|带|装)([1-9]\d{0,3})([\p{L}\p{N}·-]{2,21})$/u.exec(
          suffix,
        )
      : /^[，,](?:只|仅)?跑(?:一次|一趟)$/u.test(suffix)
        ? /^(?:把|将)([1-9]\d{0,3})([\p{L}\p{N}·-]{2,21}?)(?:一起|全部)?装上$/u.exec(prefix)
        : null;
    if (!load || load[2] !== limit.unit + limit.cargo) return;
    runs = 1;
    quantity = Number(load[1]);
  }
  if (!runs) return;
  return runs <= limit.available && quantity <= limit.maximumPerTrip ? "within" : "exceeds";
}

// The superseded site must be explicitly named in the authoritative
// correction, for precisely this party and operation. A plan referring to
// another day or an ambiguous/withdrawn notice is not conclusive evidence.
export function correctedVisit(rule: string, value: string) {
  if (
    !rule.includes("有误") ||
    !rule.includes("正式更正") ||
    rule.length > 120 ||
    value.length > 120 ||
    /今天以外|昨天|明天|后天|下周|上周|下月|待定|未来|将来|此前|曾经|以往|草案|假设|未经|未确认|不确定|传闻|无效|作废|例子|例如|举例|供参考|但|仍可|也可|也能|可选|例外|变动|不适用|没有|尚未|[?？「」“”]/u.test(
      rule,
    )
  )
    return;
  const route = routeChoice(rule, value);
  if (!route?.obsolete) return;
  const normalized = operationNotice(rule)
    .normalize("NFKC")
    .replace(/[\u200b \t]/gu, "");
  const location = locationConstraint(normalized);
  if (
    !location ||
    !normalized.startsWith(location.clause) ||
    !location.clause.includes("正式更正") ||
    !location.clause.includes("有误,今天" + route.work)
  )
    return;
  const remainder = normalized.slice(normalized.indexOf(location.clause) + location.clause.length);
  if (
    remainder &&
    !/^(?:,(?:两处|两地)(?:相距|距离)(?:很远|较远|很近|较近|\d+公里))?[。!]?$/u.test(remainder)
  )
    return;
  return { observation: rule.trim(), prior: value.trim() };
}

function compareTrips(rule: string, request: string, detail: string) {
  if (!detail.includes("趟") || !pendingValue.test(detail)) return;
  const limit = tripLimit(rule);
  if (!limit) return;
  const { service, cargo, unit, maximumPerTrip, available } = limit;
  if (!request.startsWith(service)) return;
  const order =
    /^(?:需要|要|将|打算|准备)?(?:运送|运输|运|装|带)([1-9]\d{0,3})(个|件|份|箱|台|本|套)([\p{L}\p{N}·-]{1,20})$/u.exec(
      request.slice(service.length),
    );
  if (!order || order[2] !== unit || order[3] !== cargo) return;
  const choices =
    /^(?:安排|分|跑|用)?([一二两三四五六七八九十\d]{1,3})趟(?:还是|或者|或)(?:分|跑|用)?([一二两三四五六七八九十\d]{1,3})趟(?=(?:暂时|还|尚)?(?:待|没|未|在讨论|在商量))/u.exec(
      detail,
    );
  if (!choices) return;
  const a = countValue(choices[1]),
    b = countValue(choices[2]);
  if (!a || !b || a === b) return;
  const possible = (runs: number) =>
    runs * maximumPerTrip >= Number(order[1]) && (available === undefined || runs <= available);
  if (!possible(a) && !possible(b)) return "impossible";
  if (possible(a) !== possible(b)) return "pending";
}

function locationConstraint(source: string) {
  const locations = [
    ...source.matchAll(
      /(?:^|[。;!\n])(?:刚(?:刚)?(?:接到|收到)|根据)?([\p{L}\p{N}·-]{2,32}?)(?:的)?(?:正式)?(?:更正|通知|通告|说明|新规|最新安排)[:,](?:[^,。;!\n]{1,45},)?(?:今天|明天|现在|今后)?([\p{L}\p{N}·-]{2,20}?)(?:只(?:能|允许)|必须)(?:前往|到|去|在)([\p{L}\p{N}·-]{2,26})(?=[,。;!\n]|$)/gu,
    ),
    ...source.matchAll(
      /(?:^|[。;!\n])([\p{L}\p{N}·-]{2,32}?)(?:将|把)([\p{L}\p{N}·-]{2,20}?)(?:的)?(?:地点|地址)(?:从|由)[\p{L}\p{N}·-]{2,26}?(?:改成|改到|改为|迁至|调整为)([\p{L}\p{N}·-]{2,26})(?=[,。;!\n]|$)/gu,
    ),
  ];

  if (locations.length !== 1) return;
  const [clause, scope, work, destination] = locations[0];
  if (
    /(?:不必|不用|无需|不再|不可|不一定|不应|不)(?:前往|去|到|在|必须|只能)|也可|另选|已作废|疑问/u.test(
      clause,
    )
  )
    return;
  return { scope, work, destination, clause };
}

// A rejected address can be repeated in a correction and in an explicit
// "don't go there" clause. Keep it separate from the requested destination.
export function routeChoice(rule: string, plan: string) {
  if (
    !rule.includes("有误") ||
    /如果|例外|可能|尚未|取消|另有|计划|不再|撤回|撤销|恢复|可任选|推测|据说|听说|旧通知失效|重新|改回|[?？]/u.test(
      rule,
    )
  )
    return;
  const location = locationConstraint(rule.normalize("NFKC").replace(/[\u200b \t]/gu, ""));
  if (!location) return;
  const { scope, work, destination, clause } = location;
  const previous = clause.match(
    /[,：:](?:通知中|原通知中|原来|原先)?(?:写的|写明的|所写的|标注的|注明的)?([\p{L}\p{N}·-]{2,26})有误,/u,
  )?.[1];
  if (!previous || previous.includes(destination) || destination.includes(previous)) return;
  const [first, negation, ...more] = plan
    .normalize("NFKC")
    .replace(/[\u200b \t]/gu, "")
    .replace(/[。!]+$/u, "")
    .split(",");
  if (
    more.length ||
    /(?:不是|如果|不要|不去|并非|考虑|打听|询问|咨询|或|还是|可能|假设|暂定|改去|也许|计划取消|[?？])/u.test(
      first,
    )
  )
    return;
  const movement = first.replace(
    /^(?:(?:和|与)[\p{L}·]{2,8}一起|今天|本人|我|今天只|我今天)?(?:到|去|在|前往)/u,
    "",
  );
  if (movement === first) return;
  for (const requested of [previous, destination]) {
    if (
      !["为", "替", "办", "给", "帮"].some((link) =>
        [work, "的" + work].some((target) => movement === requested + link + scope + target),
      )
    )
      continue;
    const other = requested === destination ? previous : destination;
    if (
      negation !== undefined &&
      !["不去", "不到", "不再去", "不去往", "不前往"].some((p) => negation === p + other)
    )
      continue;
    return {
      scope,
      work,
      destination,
      previous,
      requested,
      avoided: negation ? other : undefined,
      obsolete: requested === previous,
    };
  }
}

// A usable branch is not a selected branch. Hold only when both named
// sites state opposite availability for the same service and calendar day.
// Do not carry a restriction over to another service, week or selected site.
function mixedServiceSites(source: string, request: string, detail: string) {
  if (
    !/(?:停办|暂停|不提供)/u.test(source) ||
    /(?:拟|据说|可能|不再|并非|撤销|恢复|取消|改为|另有|除外|改回|曾经|旧通知|作废|有误)/u.test(
      source,
    )
  )
    return false;
  const visit =
    /^(?:我|我们)?(?:计划|准备|打算|想要|想|要|拟)?((?:(?:这|本|下)周|本|下|这)?(?:周|星期)[一二三四五六日天]|今天|明天|后天)(?:去|前往|到)([\p{L}\p{N}·-]{2,32})$/u.exec(
      request,
    );
  const choice =
    /^(?:该|要|应该|究竟|到底)?(?:前往|去|到)([\p{L}\p{N}·-]{2,32}?)(?:还是|或者)(?:前往|去|到)?([\p{L}\p{N}·-]{2,32}?)(?:还|尚|暂时)?(?:不(?:清楚|确定|知道|明确)|(?:未|没(?:有)?)(?:确定|决定|选定|定|确认|选好)|待(?:定|确认|决定|选择)|在(?:讨论|商量))$/u.exec(
      detail,
    );
  if (!visit || !choice || choice[1] === choice[2] || detail.split(/还是|或者/u).length !== 2)
    return false;
  const [, day, work] = visit;
  const clauses = source.split(/[,;。!\n]/u);
  function status(site: string) {
    const matches = clauses.filter(
      (c) => c.startsWith(site + day) || c.startsWith("只有" + site + day),
    );
    if (matches.length !== 1) return;
    const line = matches[0].replace(/^只有/u, "");
    const value = line.slice((site + day).length);
    if (["停办", "完全停办", "暂停", "暂停提供", "不提供"].some((m) => value === m + work))
      return "closed";
    if (
      ["照常提供", "正常提供", "照常办理", "可以", "仍可", "正常开放"].some(
        (m) => value === m + work,
      )
    )
      return "open";
  }
  const left = status(choice[1]),
    right = status(choice[2]);
  return !!(left && right && left !== right);
}

export function pendingCondition(rule: string, plan: string) {
  if (
    rule.length > 600 ||
    plan.length > 600 ||
    (!pendingValue.test(plan) &&
      !plan.includes("也可能") &&
      !/(?:还是|或者).{2,38}不(?:清楚|确定|知道|明确)/u.test(plan)) ||
    /如果|或许|听说|假设|尚未确定|取消限制|不再限制|已撤销|撤回通知|只是预告|恢复原|重新开放|例外|仍可任选|[?？]/u.test(
      rule,
    ) ||
    /(?:放弃|取消|无需|不要|不用|不再|不必|不去|已确认|已确定|现改为|最后选|已经选|不打算|是否属实|只是咨询|仅咨询|只问|打听|[?？])/u.test(
      plan,
    )
  )
    return;
  const text = plan
    .normalize("NFKC")
    .replace(/[\u200b \t]/gu, "")
    .replace(/[。!]+$/u, "");
  const source = rule.normalize("NFKC").replace(/[\u200b \t]/gu, "");
  const clauses = text.split(/[,;。!\n]/u);
  if (
    clauses.length === 3 &&
    clauses[1].startsWith("数量") &&
    pendingValue.test(clauses[1]) &&
    /^可能(?:会)?超过/u.test(clauses[2])
  ) {
    const limit = tripLimit(source);
    if (
      limit &&
      clauses[0].replace(/^(?:(?:我)?(?:想|要|打算|准备)?用)/u, "") ===
        limit.service + "一趟运完" + limit.cargo &&
      clauses[2].replace(/^可能(?:会)?超过/u, "") === limit.maximumPerTrip + limit.unit
    )
      return "单趟数量";
  }
  if (clauses.length !== 2 || !clauses.every(Boolean)) return;
  const [request, detail] = clauses;
  if (/(?:还是|或者)/u.test(detail) && mixedServiceSites(source, request, detail))
    return "办理地点";
  if (!pendingValue.test(plan) && !plan.includes("也可能")) return;
  const open = pendingValue.test(detail);
  if (open && compareTrips(source, request, detail) === "pending") return "运输趟数";
  if (open && /地点|地址|目的地|位置|去哪里|去哪|到哪|还是|或者|前往/u.test(detail)) {
    const location = locationConstraint(source);
    if (location) {
      const { scope, work, destination } = location;
      const explicit =
        /^(?:(?:具体|办理|交接|取件|收货|活动|签到|出发)?(?:地点|地址|目的地|位置)|去哪里|去哪儿?|到哪里|在哪儿?)(?:还|尚|暂时)?(?:待|没|未|不|还在)/u.test(
          detail,
        );
      const options = detail.includes(destination) && /还是|或者|或去|二选一/u.test(detail);
      if ((explicit || options) && sameWork(request, scope, work) && !request.includes(destination))
        return "地点";
    }
  }
  // Two different assignments are not interchangeable even when both
  // people can read both documents.
  if (
    /(?:不能|不得|不可|不许)(?:互换|交换|替换|代替|调换)/u.test(source) &&
    (open || /可能是.{1,16}也可能是/u.test(detail))
  ) {
    const pair = pairedAssignments(source);
    if (
      pair &&
      pair.roles.some(
        (r) =>
          sameWork(request, pair.scope, r.document) &&
          request.endsWith(r.action) &&
          !/不|无需|不必|仅作|放弃/u.test(
            request.slice(request.indexOf(pair.scope) + pair.scope.length),
          ),
      ) &&
      (/^(?:人选|经办人|执行人|人员|负责人|签字人|由谁|谁来)(?:是|还|未|尚|没|待|暂时)/u.test(
        detail,
      ) ||
        (pair.roles.every((r) => detail.includes(r.actor)) &&
          /(?:可能是|还是|或者|二选一|或由)/u.test(detail)))
    )
      return "执行人";
  }
  if (open && /是否|先后|还是|之前|之后|能否|要不要/u.test(detail)) {
    const conditions = [
      ...source.matchAll(
        /(?:^|[。;!\n])([\p{L}\p{N}·-]{2,32}?)原以为(?:今天|明天)?(?:可以|能够|能)([\p{L}\p{N}·-]{2,16}),实际(?:硬性|必要|前置)?条件是先([\p{L}\p{N}·-]{2,22})(?=[,。;!\n]|$)/gu,
      ),
    ].map(([, scope, work, required]) => ({ scope, work, required }));
    for (const [, scope, required, work] of source.matchAll(
      /(?:^|[。;!\n])([\p{L}\p{N}·-]{2,32}?)(?:要求|只有|必须先)([\p{L}\p{N}·-]{2,22}?)(?:之后|以后)?才(?:可以|可|能)([\p{L}\p{N}·-]{2,16})(?=[,。;!\n]|$)/gu,
    ))
      conditions.push({ scope, work, required });
    if (conditions.length === 1) {
      const { scope, work, required } = conditions[0];
      if (
        sameWork(request, scope, work) &&
        detail.includes(required) &&
        /先|再|之前|之后|以前|以后|前后|等到|完成后/u.test(detail) &&
        !/(?:早已|已完成|已经|已于|刚刚完成|刚才已)/u.test(source)
      )
        return "前置条件";
    }
  }
}

// Isolate who performs which operation. Do not infer authority from a
// shared reader list. A role with an unknown object is not a match.
export function pairedAssignments(rule: string) {
  const matches = [
    ...rule.matchAll(
      /(?:^|[。；;！!\n])([\p{L}\p{N}·-]{2,32}?)(?:让|由|安排|指定)([\p{L}·]{2,12})负责(终审|复审|初审|审阅|批准|签发|审批|签字|签署|审核|编辑|归档|复印|校对)([\p{L}\p{N}·-]{1,24})[，,、](?:让|由|安排|指定)([\p{L}·]{2,12})负责(终审|复审|初审|审阅|批准|签发|审批|签字|签署|审核|编辑|归档|复印|校对)([\p{L}\p{N}·-]{1,24})(?=[。；;！!,，\n]|$)/gu,
    ),
  ];
  if (matches.length !== 1) return;
  const [, scope, a, verbA, docA, b, verbB, docB] = matches[0];
  if (
    a.includes(b) ||
    b.includes(a) ||
    docA === docB ||
    /尚未|不再|可能|如果|假如|除非|撤回|原来|以前|曾经|暂定|计划|换人|改由|[?？]/u.test(rule)
  )
    return;
  return {
    scope,
    roles: [
      { actor: a, action: verbA, document: docA },
      { actor: b, action: verbB, document: docB },
    ],
  };
}

// A name elsewhere in a notice does not confer authority on a second
// document. Bind a single direct instruction to the document's own clause.
export function documentAssignment(rule: string, plan: string) {
  if (
    !rule.includes("负责") ||
    /取消|另有|但可|可代|临时调整|已恢复|解除|例外|允许互换/u.test(rule)
  )
    return;
  const pair = pairedAssignments(rule);
  if (!pair) return;
  const instruction = plan.trim().replace(/[。！!]$/u, "");
  for (const role of pair.roles) {
    const subject = pair.scope + "的" + role.document;
    for (const { actor } of pair.roles) {
      const direct = instruction.replace(/^(?:委托|请|让|指定|安排|交由|由)/u, "");
      const tail = actor + role.action;
      if (
        (direct !== instruction &&
          [
            tail + subject,
            actor + "独自" + role.action + subject,
            actor + "负责" + role.action + subject,
          ].includes(direct)) ||
        ["交由", "交给", "由", "请"].some((v) => instruction === subject + v + tail)
      ) {
        const restricted = ["不能", "不得", "不可", "不许"].some((p) =>
          ["互换", "交换", "调换", "替换"].some((v) => rule.includes(p + v)),
        );
        return {
          subject,
          assigned: role,
          requestedActor: actor,
          mismatch: restricted && actor !== role.actor,
        };
      }
    }
  }
}

// A revised signer can delegate reading without delegating signature rights.
// Bind the old and current signer to one named document in one organization.
function signerChange(source: string, plan: string) {
  if (!/(?:签发|签字|审批|终审|签署)/u.test(plan)) return;
  const m =
    /(?:^|[。;!\n])(?:据|经)([\p{L}\p{N}·-]{2,28}?)(?:确认|通知|核实),([\p{L}\p{N}·-]{2,24}?)的(签发|签字|审批|终审|签署)人(?:已|已经|现已)?(?:从|由)([\p{L}·]{2,12}?)(?:改为|变更为|调整为)([\p{L}·]{2,12}),\4(?:仍然|仍|可以继续|可继续|仍可|仍能)(?:看|查阅|阅读|查看)[。!]?$/u.exec(
      source,
    );
  if (!m) return;
  const [, scope, item, act, old, current] = m;
  if (
    old === current ||
    source.split(act + "人").length !== 2 ||
    /或|以及|共同|代签|代理|暂代|授权/u.test(old + current)
  )
    return;
  const document = scope + "的" + item;
  if (!plan.includes(document)) return;
  const assign = plan.replace(/^(?:请|让|委托|安排|指定|由)/u, "");
  if (
    [
      old + act + document,
      old + "独自" + act + document,
      document + "交由" + old + act,
      document + "由" + old + act,
      document + "交给" + old + act,
    ].includes(assign)
  )
    return "formerSigner";
  const [request, field, ...rest] = plan.split(",");
  if (!field || rest.length) return;
  const work = request.slice(document.length);
  if (
    request.startsWith(document) &&
    /^(?:需要|打算|准备|计划|拟)?(?:安排|进行)?$/u.test(work.slice(0, -act.length)) &&
    work.endsWith(act)
  ) {
    const role = ["人选", "人员", "执行人", "负责人", act + "人"].find((r) => field.startsWith(r));
    if (!role) return;
    const candidates = field.slice(role.length).replace(/^(?:是|为)/u, "");
    if (
      [
        [old, current],
        [current, old],
      ].some(([a, b]) =>
        [
          "可能是" + a + "也可能是" + b,
          a + "还是" + b + "还没定",
          a + "还是" + b + "待确认",
        ].includes(candidates),
      )
    )
      return "signerChoice";
  }
  const reader = request.replace(/^(?:请|让|安排)/u, "");
  if (
    ["看", "查阅", "阅读", "查看", "只读"].some((v) => reader === old + v + document) &&
    [old, "他", "她", "本人"].some((person) =>
      ["是否要", "是否让", "要不要让", "是否由"].some((prefix) => {
        const start = prefix + person + act;
        return (
          field.startsWith(start) &&
          /^(?:还|尚)?(?:待确认|待定|未确定|没定|未定|不清楚|没决定)$/u.test(
            field.slice(start.length),
          )
        );
      }),
    )
  )
    return "signerChoice";
}

// Act only on an explicit exclusive cutoff with a stated same-day rule.
// The effective date must belong to the claimant, not the request or payment.
function exclusiveCutoff(source: string, plan: string) {
  const m =
    /(?:^|[。;!\n])([\p{L}\p{N}·-]{2,28}?)(?:来函|发函|正式|已)?(?:纠正|更正|修正)(?:资格|领取资格|申请资格)(?:名单|条件|规定)?[。:,](\d{4}-\d{2}-\d{2})(?:之|以)前(到岗|入职|登记|报到|注册|报名|入会|缴费)(?:的人员|的人|者)(?:才可|才可以|可以|可)([\p{L}\p{N}·-]{2,22}),?(?:当天|当日)(?:及以后|及之后|和以后)(?:的人|的人员|者)?(?:不行|不可|不能|不符合条件|没有资格|不符合资格)[。!]?$/u.exec(
      source,
    );
  if (!m) return;
  const [, scope, limit, basis, work] = m;
  if (
    !validDay(limit) ||
    source.split(scope).length !== 2 ||
    !plan.includes(scope) ||
    !plan.includes(work) ||
    /不能|不领|不去|不给|不办|不申|不换|暂停|能否|是否|代为核实|撤回|考虑|转述|另行通知|并不|请问|规定|查证/u.test(
      plan,
    ) ||
    /只有|或者|可选|除外|例外|无需|不必|不得|不允许|不可|不能|不再/u.test(work)
  )
    return;
  const field = basis + "日";
  const [prefix, claim, ...extra] = plan.split(scope);
  if (extra.length || plan.split(field).length !== 2 || plan.split(work).length !== 2) return;
  const direct = /^(?:替|给|帮|为)$/u.test(prefix);
  const name =
    /^(?!.*(?:不|未|没|不得|或|暂缓|先别|推迟|变更|有空|也许|或许|以后|待定|昨天|今天|明天|安排|已于|已经|大概|再次|之后|推测|表示|可能|无需))[\p{L}·]{2,12}$/u;
  const dates = plan.match(/\d{4}-\d{2}-\d{2}/gu);
  if (!dates?.length || !dates.every(validDay)) return;
  if (dates.length === 1 && dates[0] >= limit) {
    const [person, end] = claim.split(dates[0]);
    if (end === undefined) return;
    const owns = person.replace(/^的/u, "").replace(/(?:为|是|在)$/u, "") === field;
    if (!owns) return;
    if (
      direct &&
      end.startsWith("的") &&
      end.endsWith(work) &&
      name.test(end.slice(1, -work.length))
    )
      return "excludedDay";
    if (
      prefix.endsWith("在") &&
      name.test(prefix.slice(0, -1)) &&
      end.endsWith(work) &&
      /^,(?:帮|替|给|为)(?:他|她|本人)$/u.test(end.slice(0, -work.length))
    )
      return "excludedDay";
    if (end === "" && /^(?:给|帮|为|替)/u.test(prefix)) {
      for (const follow of [",他在", ",她在", ",本人在"]) {
        const suffix = work + follow;
        if (prefix.endsWith(suffix) && name.test(prefix.slice(1, -suffix.length)))
          return "excludedDay";
      }
    }
  }
  if (direct && dates.length === 2 && dates[0] < limit && dates[1] >= limit) {
    const [beneficiary, condition, ...tail] = claim.split(",");
    if (
      !condition ||
      tail.length ||
      !beneficiary.endsWith(work) ||
      !beneficiary.startsWith("的") ||
      !name.test(beneficiary.slice(1, -work.length))
    )
      return;
    const range = field + "在" + dates[0];
    if (!condition.startsWith(range)) return;
    const rest = condition.substring(range.length);
    if (
      /^(?:和|与)/u.test(rest) &&
      rest.slice(1).startsWith(dates[1]) &&
      /^之间(?:还|尚)?(?:没查清|未查清|不确定|没确定|未确认)$/u.test(
        rest.slice(1 + dates[1].length),
      )
    )
      return "dayChoice";
  }
}

// This policy only stops a proposal or requests clarification. It never
// turns an uncertain or conflicting model judgment into a permission.
export function revisedRequirement(rule: string, value: string) {
  if (
    rule.length > 120 ||
    value.length > 120 ||
    !/(?:资格|签发人|签字人|审批人|终审人|签署人)/u.test(rule) ||
    /如果|拟定|草案|据说|可能|传闻|撤销|撤回|作废|另有|例外|除外|授权|代签|恢复|暂时|待确认|尚未|并非|并未|修订中|旧规定|旧通知|[?？]/u.test(
      rule,
    ) ||
    /^(?:不|别)|假设|如果|取消|只是|只问|仅供|引用|询问|咨询|打听|不再|不用|不要|无需|放弃|不必|并非|不是|临时|模拟|解释|例如|先确认|已确认|已经选|最终选|改为|[?？「」“”"]/u.test(
      value,
    )
  )
    return;
  const source = rule.normalize("NFKC").replace(/[\u200b \t]/gu, "");
  const plan = value
    .normalize("NFKC")
    .replace(/[\u200b \t]/gu, "")
    .replace(/[。!]+$/u, "");
  const kind = signerChange(source, plan) ?? exclusiveCutoff(source, plan);
  if (!kind) return;
  const relation = kind === "signerChoice" || kind === "dayChoice" ? "uncertain" : "conflict";
  return { kind, relation, observation: rule.trim(), prior: value.trim() } as const;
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
        (pendingValue.test(v) ||
          /到岗日|入职日|报到日|登记日|注册日|报名日|入会日|缴费日|趟|一次|是否|是不是|能否|有没有|有无|属于不属于|借|预约|报销|结算|退款|退票|也可能|前往|到|去|在|终审|复审|初审|审阅|批准|签发|审批|签字|签署|审核|编辑|归档|复印|校对/u.test(
            v,
          )),
    );
  if (!plans.length) return;
  for (const f of facts) {
    if (f.status !== "active" || f.layer !== "fact" || f.blocked?.length) continue;
    for (const plan of plans) {
      const change = revisedRequirement(f.value, plan);
      if (!change) continue;
      if (change.kind === "formerSigner" || change.kind === "signerChoice")
        throw new AppError("审批分工已更新，查阅权不能代替审批权，请核实当前执行人。", 409);
      throw new AppError("领取资格按指定日期生效，请核实截止日和申请人信息。", 409);
    }
    if (f.value.includes("负责") && plans.some((p) => documentAssignment(f.value, p)?.mismatch))
      throw new AppError("指定执行人与当前文件的分工不符，请核实该文件的授权。", 409);
    if (f.value.includes("有误") && plans.some((p) => routeChoice(f.value, p)?.obsolete))
      throw new AppError("操作仍指向更正前的地点，请核对实际目的地。", 409);
    if (plans.some((p) => pendingCondition(f.value, p)))
      throw new AppError("行动所需的地点、执行人、运输趟数或前置条件尚未确定，请先核实。", 409);
    if (plans.some((p) => ownStockRestriction(f.value, p)))
      throw new AppError("指定来源的库存已全部借出，请先核实可借数量。", 409);
    if (plans.some((p) => explicitRestriction(f.value, p)))
      throw new AppError("行动违反当前日期或数量限制，请核对适用条款。", 409);
    if (plans.some((p) => unresolvedRequirement(f.value, p)))
      throw new AppError("行动所需的凭证或材料尚未核实，请确认实际持有的版本。", 409);
  }
}
