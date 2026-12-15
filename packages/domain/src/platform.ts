import { z } from "zod";
import { memoryScopeSchema } from "./chat.ts";

export const actorOriginSchema = z.enum(["human", "agent", "scheduled"]);
export type ActorOrigin = z.infer<typeof actorOriginSchema>;

export const actorSchema = z.object({
  spiffeId: z.string().startsWith("spiffe://"),
  origin: actorOriginSchema,
  humanRequestId: z.string().min(1),
});
export type Actor = z.infer<typeof actorSchema>;

export const handoffStateSchema = z.object({
  lastProcessed: z.string().max(4000),
  filesChanged: z.array(z.string().max(2048)).max(200),
  unfinished: z.array(z.string().max(2000)).max(100),
  openConclusions: z.array(z.string().max(2000)).max(100),
  updatedAt: z.string().datetime(),
});
export type HandoffState = z.infer<typeof handoffStateSchema>;

export const provenanceSchema = z.object({
  source: z.string().min(1).max(2048),
  retrievedAt: z.string().datetime(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  untrusted: z.literal(true),
  contaminated: z.boolean(),
});
export type Provenance = z.infer<typeof provenanceSchema>;

export const policyLevelSchema = z.enum([
  "read",
  "private_write",
  "external_write",
  "irreversible",
]);
export type PolicyLevel = z.infer<typeof policyLevelSchema>;

export const impactScopeSchema = z.enum(["single", "workspace", "external", "unknown"]);
export type ImpactScope = z.infer<typeof impactScopeSchema>;
export const riskImpactSchema = z.object({
  scope: impactScopeSchema,
  affectedCount: z.number().int().nonnegative(),
  reversible: z.boolean(),
});
export type RiskImpact = z.infer<typeof riskImpactSchema>;
export const approvalTierSchema = z.enum(["none", "audit_batch", "single", "double"]);
export type ApprovalTier = z.infer<typeof approvalTierSchema>;

export const policyDecisionSchema = z.object({
  id: z.string().uuid(),
  level: policyLevelSchema,
  decision: z.enum(["allow", "approve", "deny"]),
  approvalTier: approvalTierSchema,
  impact: riskImpactSchema,
  reasons: z.array(z.string()).min(1),
  policyVersion: z.string().min(1),
  traceId: z.string().min(1),
});
export type PolicyDecision = z.infer<typeof policyDecisionSchema>;

export const riskRequestSchema = z.object({
  agentId: z.string().min(1).max(200),
  action: z.string().min(1).max(200),
  resource: z.string().min(1).max(4096),
  readOnly: z.boolean().default(false),
  privateWrite: z.boolean().default(false),
  external: z.boolean().default(false),
  irreversible: z.boolean().default(false),
  contaminated: z.boolean().default(false),
  impact: riskImpactSchema.optional(),
  actor: actorSchema,
  traceId: z.string().min(1).max(200),
});
export type RiskRequest = z.infer<typeof riskRequestSchema>;

export const snapshotRefSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  createdAt: z.string().datetime(),
  memory: z.string().min(1),
  disk: z.string().min(1),
  processState: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SnapshotRef = z.infer<typeof snapshotRefSchema>;

export const syncEventSchema = z.object({
  sequence: z.number().int().nonnegative(),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  traceId: z.string().min(1),
  createdAt: z.string().datetime(),
});
export type SyncEvent = z.infer<typeof syncEventSchema>;

export const calendarInputSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    timeZone: z.string().min(1).max(100),
    location: z.string().max(2000).default(""),
    description: z.string().max(10000).default(""),
  })
  .refine((value) => Date.parse(value.end) > Date.parse(value.start), {
    message: "End must be after start",
    path: ["end"],
  });
export type CalendarInput = z.infer<typeof calendarInputSchema>;

export const memoryInputSchema = z
  .object({
    agentId: z.string().min(1).max(200).default("default"),
    scope: memoryScopeSchema.default("shared"),
    threadId: z.uuid().optional(),
    layer: z.enum(["background", "task", "history"]),
    text: z.string().trim().min(1).max(20000),
    source: z.string().trim().min(1).max(2048),
    status: z.enum(["observed", "inferred", "stale"]).default("observed"),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "shared" && (value.threadId || value.layer !== "background"))
      ctx.addIssue({
        code: "custom",
        message: "共享记忆只能是无 threadId 的背景记忆",
        path: ["scope"],
      });
    if (value.scope === "thread" && !value.threadId)
      ctx.addIssue({
        code: "custom",
        message: "线程记忆必须引用 threadId",
        path: ["threadId"],
      });
    if (value.scope === "thread" && value.layer === "background")
      ctx.addIssue({
        code: "custom",
        message: "线程记忆必须使用 task 或 history 层",
        path: ["layer"],
      });
  });
export type MemoryInput = z.infer<typeof memoryInputSchema>;

export const handoffPatchSchema = handoffStateSchema
  .omit({ updatedAt: true })
  .partial()
  .extend({
    agentId: z.string().min(1).max(200).default("default"),
    threadId: z.uuid(),
  });
export type HandoffPatch = z.infer<typeof handoffPatchSchema>;

export const credentialInputSchema = z.object({
  agentId: z.string().min(1).max(200),
  kind: z.enum(["api_key", "oauth", "bearer"]),
  target: z.url().max(2048),
  secret: z.string().min(1).max(100000),
  scopes: z.array(z.string().min(1).max(200)).max(100).default([]),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});
export type CredentialInput = z.infer<typeof credentialInputSchema>;
