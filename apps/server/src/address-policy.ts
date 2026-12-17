import type { ProposalInput } from "../../../packages/domain/src/index.ts";

import { AppError } from "./errors.ts";
import type { Fact } from "./personal.ts";

export const addressKeys = ["住址", "家庭住址", "收货地址", "配送地址", "办公地址", "公司地址"];
const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,，。；;、\u200b]+/gu, "");
export const hiddenAddress = "〔涉及已失效地址，请核对当前地址〕";
export function retiredMailboxPolicy(previous: string[], facts: Fact[]) {
  const normalizeMailbox = (value: string) => value.trim().toLowerCase();
  const active = new Set(
    facts
      .filter((f) => /(邮箱|邮件地址)$/.test(f.key) && f.status === "active" && !f.blocked?.length)
      .map((f) => normalizeMailbox(f.value)),
  );
  const retired = new Set(previous.map(normalizeMailbox).filter((v) => !active.has(v)));
  return (text: string) =>
    retired.size > 0 &&
    text.includes("@") &&
    (retired.has(normalizeMailbox(text)) ||
      (text.match(/[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}/gi) ?? []).some(
        (v) => retired.has(normalizeMailbox(v)),
      ));
}
export function addressPolicy(values: string[], facts: Fact[]) {
  const active = facts
    .filter((f) => addressKeys.includes(f.key) && f.status === "active" && !f.blocked?.length)
    .map((f) => normalize(f.value))
    .sort((a, b) => b.length - a.length);
  const retired = values.map(normalize).filter((v) => v.length >= 4 && !active.includes(v));
  const extensions = active.filter((v) => retired.some((r) => v.includes(r)));
  return (text: string) => {
    if (!retired.length) return false;
    let candidate = normalize(text);
    for (const value of extensions) candidate = candidate.replaceAll(value, "\n");
    return retired.some((value) => candidate.includes(value));
  };
}
export function checkDestination(input: ProposalInput, retired: (text: string) => boolean) {
  if (input.kind === "calendar.delete") return;
  const fields =
    input.kind === "email.send"
      ? [input.data.subject, input.data.body, ...input.data.to, ...input.data.cc, ...input.data.bcc]
      : [input.data.title, input.data.location, input.data.description, ...input.data.attendees];
  if (fields.some(retired))
    throw new AppError("委派内容含已失效地址，请核对当前地址后重新准备。", 409);
}
