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
    .filter((v) => v.length <= 600 && /是否|是不是|能否|有没有|有无|属于不属于/u.test(v));
  if (!plans.length) return;
  for (const f of facts) {
    if (f.status !== "active" || f.layer !== "fact" || f.blocked?.length) continue;
    if (plans.some((p) => unresolvedRequirement(f.value, p)))
      throw new AppError("行动所需的凭证或材料尚未核实，请确认实际持有的版本。", 409);
  }
}
