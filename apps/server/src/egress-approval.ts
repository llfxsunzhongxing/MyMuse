import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { snapshot } from "./personal.ts";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const egressRequestSchema = z.object({
  agentId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  credentialId: z.string().uuid(),
  target: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  }),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  scopes: z.array(z.string().min(1).max(256)).max(32).default([]),
  bodySha256: sha256,
});
export const egressIssueSchema = egressRequestSchema.extend({
  approvalId: z.string().uuid(),
  actionHash: sha256,
});
export const egressReviewSchema = z.object({
  actionHash: sha256,
  decision: z.enum(["approve", "deny"]),
});

export type EgressIssue = z.infer<typeof egressIssueSchema>;
type EgressRequest = z.infer<typeof egressRequestSchema>;
type Approval = {
  memoryStamp?: string;
  id: string;
  request: EgressRequest;
  actionHash: string;
  humanRequestId: string;
  status: "awaiting_review" | "approved" | "denied" | "consumed";
  expiresAt: string;
};
const kind = "egress-approvals";

function requestHash(request: unknown) {
  const { scopes, ...fields } = egressRequestSchema.parse(request);
  return createHash("sha256")
    .update(JSON.stringify({ ...fields, scopes: [...new Set(scopes)].sort() }))
    .digest("hex");
}

export async function prepareEgressApproval(
  db: Store,
  owner: string,
  raw: unknown,
  traceId: string,
) {
  const request = egressRequestSchema.parse(raw);
  return db.insertIfAbsent<Approval>(owner, kind, {
    id: randomUUID(),
    request,
    actionHash: requestHash(request),
    memoryStamp: (await snapshot(db, owner, request.agentId)).stamp,
    humanRequestId: traceId,
    status: "awaiting_review",
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  });
}

export async function validatePersonalApproval(db: Store, owner: string, approval: Approval) {
  const state = await snapshot(db, owner, approval.request.agentId);
  if (approval.memoryStamp ? approval.memoryStamp !== state.stamp : state.revision > 0)
    throw new AppError("个人状态已变化，请重新准备出口审批。", 409);
}
export async function reviewEgressApproval(db: Store, owner: string, id: string, raw: unknown) {
  const { actionHash, decision } = egressReviewSchema.parse(raw);
  const approval = await db.get<Approval>(owner, kind, id);
  if (!approval) throw new AppError("Egress approval not found", 404);
  if (Date.parse(approval.expiresAt) <= Date.now())
    throw new AppError("Egress approval has expired", 409);
  if (decision === "approve") await validatePersonalApproval(db, owner, approval);
  const updated = await db.compareAndSwap<Approval>(
    owner,
    kind,
    id,
    { status: "awaiting_review", actionHash },
    { status: decision === "approve" ? "approved" : "denied" },
  );
  if (!updated) throw new AppError("Egress approval changed or was already reviewed", 409);
  return updated;
}

export async function claimEgressApproval(db: Store, owner: string, input: EgressIssue) {
  const request = egressIssueSchema.parse(input);
  const approval = await db.get<Approval>(owner, kind, request.approvalId);
  if (
    approval?.status !== "approved" ||
    approval.actionHash !== request.actionHash ||
    approval.actionHash !== requestHash(request) ||
    Date.parse(approval.expiresAt) <= Date.now()
  ) {
    throw new AppError("A matching human-approved action is required before external egress", 403);
  }
  await validatePersonalApproval(db, owner, approval);
  const claimed = await db.compareAndSwap<Approval>(
    owner,
    kind,
    approval.id,
    { status: "approved", actionHash: approval.actionHash },
    { status: "consumed" },
  );
  if (!claimed) throw new AppError("Egress approval was already used", 409);
  return claimed;
}
