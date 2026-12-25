import type { ProposalInput } from "../../../packages/domain/src/index.ts";
import { collectionNeedsReview } from "./collection-policy.ts";
import { AppError } from "./errors.ts";
import type { Fact } from "./personal.ts";

// Narrow, one-way safety check. Matching can require a clarification, never
// grant permission. Ignore inferred facts, other scopes and expired versions.
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/\r?\n/gu, "。")
    .replace(/[\s\u200b]/gu, "")
    .toLowerCase();
const outward =
  /(?:外发|外传|公开发布|(?:向外部?|对外|给外部)(?:分享|公开|发布|发送|发放|转发|传送|传输|披露|提供)|(?:发|转发|发送|交|交付|提供|分享)给外部)/u;
const revoked = /(?:撤回|收回|撤销|取消|禁止|不得|不准|不允许|停用)/u;
const hypothetical =
  /(?:假如|假设|如果|一旦|(?:考虑|可能|计划|打算|将要|准备)(?:要|会|再)?(?:撤回|收回|撤销|取消|禁止)|是否|尚未|没有|未曾|并未|并非|从未|不要撤|请勿|解除禁|不再禁止|恢复|取消禁|重新授权|没有撤回|未撤回|未收回|未撤销|撤回禁令|解除限制|[?？])/u;
const resources = [
  /(?:撤回|收回|撤销|取消)了?(?:向外部?|对外)(?:分享|公开|发送|发布|提供|转发)(.{2,80}?)的(?:权限|授权|许可)$/u,
  /(?:撤回|收回|撤销|取消)了?(.{2,80}?)的(?:外发|外传|对外分享|公开发布)(?:授权|权限|许可)$/u,
  /^(?:关于|有关)?(.{2,80}?)(?:的)?(?:外发|外传|对外分享|公开发布)(?:授权|权限|许可)(?:现已|已|被|已被)?(?:撤回|收回|撤销|取消|停用)$/u,
  /^(?:关于|有关)?(.{2,80}?)(?:现已|已|现)?(?:禁止|不得|不准|不允许)(?:外发|外传|对外分享|公开发布)$/u,
  /(?:禁止|不得|不准|不允许)(?:外发|外传|对外分享|公开发布)(.{2,80})$/u,
];
const negated =
  /(?:无须|不用|不需要|不再|不得|并未|拒绝|不会|没有|不可|不要|禁止|撤回|取消|不允许|未授权|避免|收回|撤销|不对外|不向外|不外发|不外传)/u;

const restricted =
  /^(?:关于|有关)?([\p{L}\p{N}_.-]{2,80}?)(?:只可|仅可|仅限|仅供|只限|只能)(?:在|供)?(?:内部|本地)(?:使用|查阅|传阅|查用|阅读|留存|保管|浏览|参考|查看|存档)$/u;
const ban = /^(?:禁止|不得|不准|不可|不能|不许|不允许)(?:再|将其|继续)?/u;
const undecided =
  /(?:尚未|还没|未|没有)(?:决定|敲定|明确|确定|定|选择)|待(?:定|核实|确认|选择)|二选一/u;

function internalUse(normalized: string) {
  const names: string[] = [];
  const parts = normalized.split(/[。!！,;:]/u);
  for (let i = 1; i < parts.length; i++) {
    const name = restricted.exec(parts[i - 1])?.[1];
    if (!name || /^(?:该|此|其|上面|这个|这份|任何|全部|所有)/u.test(name)) continue;
    const restriction = parts[i].replace(ban, "");
    if (restriction === parts[i] || !outward.test(restriction)) continue;
    // Don't bind a ban on a different named object in the next clause.
    if (!restriction.replace(outward, "").replace(name, "")) names.push(name);
  }
  return names;
}

// Preserve a hard conflict unless the only requested decision is an
// unresolved choice between expressly permitted and forbidden uses.
export function pendingDisclosure(observation: string, plan: string) {
  const rule = normalize(observation);
  const value = normalize(plan).replace(/[。!]$/u, "");
  if (
    hypothetical.test(rule) ||
    !undecided.test(value) ||
    /[。;!?:]|必须|已经|立即|马上|仍要|先把|已选|直接|同时|还要|并且|随后|务必/u.test(value)
  )
    return false;
  const branches = value.split(/还是|或者|也可能|或是/u);
  if (branches.length !== 2) return false;
  const internal = /(?:内部|本地)(?:使用|查阅|传阅|查用|阅读|留存|保管|浏览|参考|查看|存档)/u;
  if (!branches.some((b) => internal.test(b) && !outward.test(b))) return false;
  const branch = branches.find((b) => outward.test(b) && !negated.test(b) && !internal.test(b));
  if (!branch || !/(?:可能|还是|或者|或是)/u.test(value)) return false;
  return internalUse(rule).some(
    (name) =>
      value.includes(name) &&
      mentionsTransfer(value, name) &&
      !branch
        .replace(name, "")
        .replace(outward, "")
        .replace(/(?:可能|也许|考虑|打算|计划|[，,])/gu, ""),
  );
}

function targets(observation: string) {
  const normalized = normalize(observation);
  if (hypothetical.test(normalized)) return [];
  const names = internalUse(normalized);
  if (!revoked.test(normalized)) return names;
  for (const clause of normalized.split(/[。!！,;:]/u)) {
    for (const pattern of resources) {
      const name = pattern.exec(clause)?.[1];
      if (name && !/^(?:该|此|其|上面|这个|这份|任何|全部|所有)/u.test(name)) {
        names.push(name);
        break;
      }
    }
  }
  return names;
}

function mentionsTransfer(plan: string, name: string) {
  if (!plan.includes(name)) return false;
  for (const sentence of plan.split(/[。!！?？;\n]/u)) {
    if (!sentence.includes(name) || !outward.test(sentence)) continue;
    const branches = sentence.split(/,|还是|或者|也可能/u);
    if (branches.some((b) => b.includes(name) && outward.test(b) && !negated.test(b))) return true;
    // For two alternatives the shared resource may occur before the comma.
    // An internal option alone does not resolve a pending channel decision.
    if (
      undecided.test(sentence) &&
      /内部|本地|自用|留存|仅自己/u.test(sentence) &&
      /还是|或者|也可能|二选一|或是|也许/u.test(sentence) &&
      branches.some((b) => outward.test(b) && !negated.test(b))
    )
      return true;
  }
  return false;
}

export function disclosureNeedsReview(observation: string, plan: string) {
  const value = normalize(plan);
  return outward.test(value) && targets(observation).some((name) => mentionsTransfer(value, name));
}

export function checkDisclosure(input: ProposalInput, facts: Fact[]) {
  if (input.kind === "calendar.delete") return;
  const fields =
    input.kind === "email.send"
      ? [input.data.subject, input.data.body]
      : [input.data.title, input.data.description];
  const plans = fields.filter((v): v is string => !!v).map(normalize);
  const outwardPlans = plans.filter((v) => outward.test(v));
  const pickupPlans = plans.filter((v) => /取|领|提货|自提|交接|办理|调阅/u.test(v));
  if (!outwardPlans.length && !pickupPlans.length) return;
  for (const fact of facts) {
    if (fact.status !== "active" || fact.blocked?.length || fact.layer !== "fact") continue;
    if (pickupPlans.some((plan) => collectionNeedsReview(fact.value, plan)))
      throw new AppError("领取地点已经变更，请核实物品和取件地点。", 409);
    if (!outwardPlans.length) continue;
    for (const name of targets(fact.value))
      if (outwardPlans.some((plan) => mentionsTransfer(plan, name)))
        throw new AppError("涉及已撤回的对外分享权限，请先确认资料的使用方式。", 409);
  }
}
