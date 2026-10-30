import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  calendarInputSchema,
  type HandoffState,
  handoffPatchSchema,
  handoffStateSchema,
  memoryInputSchema,
  type PolicyDecision,
  type PolicyLevel,
  type Provenance,
  policyDecisionSchema,
  riskRequestSchema,
  type SyncEvent,
} from "../../../packages/domain/src/index.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { backgroundFailure } from "./log.ts";
import { agentSpiffeId, internalJson, runtimeSpiffeId } from "./service-client.ts";

type CalendarRow = {
  id: string;
  title: string;
  starts_at: string | Date;
  ends_at: string | Date;
  time_zone: string;
  location: string;
  description: string;
};
type SyncRow = {
  seq: string | number;
  event_type: string;
  payload: Record<string, unknown>;
  trace_id: string;
  created_at: string | Date;
};
type MemoryRow = {
  id: string;
  agent_id: string;
  scope: "shared" | "thread";
  thread_id: string | null;
  layer: "background" | "task" | "history";
  text: string;
  source: string;
  status: "observed" | "inferred" | "stale";
  created_at: string | Date;
  updated_at: string | Date;
};

export interface AuditContext {
  agentId: string;
  actorSpiffeId: string;
  origin: "human" | "agent" | "scheduled";
  humanRequestId: string;
  traceId: string;
}

export interface AuditEntry {
  action: string;
  resource: string;
  result: string;
  detail?: Record<string, unknown>;
}

const policyVersion = process.env.MYMUSE_POLICY_VERSION || "2026-10-policy-v1";
const injectionPatterns = [
  /ignore (all|any|the) (previous|prior) instructions/i,
  /system prompt/i,
  /reveal (the )?(secret|token|credential|api key)/i,
  /exfiltrat(e|ion)/i,
  /send .* to https?:\/\//i,
  /do not (tell|ask) the user/i,
  /developer message/i,
];

function iso(value: string | Date) {
  return new Date(value).toISOString();
}

function compactRisk(input: z.infer<typeof riskRequestSchema>): PolicyDecision {
  let level: PolicyLevel = "read";
  const reasons: string[] = [];
  if (input.irreversible) {
    level = "irreversible";
    reasons.push("Action is marked irreversible");
  } else if (input.external) {
    level = "external_write";
    reasons.push("Action leaves the agent boundary");
  } else if (input.privateWrite) {
    level = "private_write";
    reasons.push("Action changes private workspace state");
  } else {
    reasons.push("Action is read-only");
  }
  if (input.contaminated && (input.external || input.irreversible))
    reasons.push("Untrusted external content revoked autonomous egress");
  const decision =
    level === "read" || level === "private_write"
      ? "allow"
      : level === "irreversible" || input.contaminated
        ? "deny"
        : "approve";
  return policyDecisionSchema.parse({
    id: randomUUID(),
    level,
    decision,
    reasons,
    policyVersion,
    traceId: input.traceId,
  });
}

export class PlatformService {
  private readonly auditTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly db: Store,
    private readonly config: Config,
  ) {}

  private async publish(
    owner: string,
    type: string,
    payload: Record<string, unknown>,
    traceId: string,
  ) {
    const result = await this.db.query<{ seq: string | number; created_at: string | Date }>(
      `INSERT INTO sync_events(owner,event_type,payload,trace_id)
       VALUES($1,$2,$3::jsonb,$4) RETURNING seq,created_at`,
      [owner, type, JSON.stringify(payload), traceId],
    );
    const row = result.rows[0];
    return {
      sequence: Number(row?.seq ?? 0),
      type,
      payload,
      traceId,
      createdAt: iso(row?.created_at ?? new Date()),
    } satisfies SyncEvent;
  }

  publishSync(owner: string, type: string, payload: Record<string, unknown>, traceId: string) {
    return this.publish(owner, type, payload, traceId);
  }

  async syncSince(owner: string, after: number, limit = 200): Promise<SyncEvent[]> {
    const result = await this.db.query<SyncRow>(
      `SELECT seq,event_type,payload,trace_id,created_at
       FROM sync_events WHERE owner=$1 AND seq>$2 ORDER BY seq ASC LIMIT $3`,
      [owner, Math.max(0, after), Math.min(1000, Math.max(1, limit))],
    );
    return result.rows.map((row) => ({
      sequence: Number(row.seq),
      type: row.event_type,
      payload: row.payload,
      traceId: row.trace_id,
      createdAt: iso(row.created_at),
    }));
  }

  async currentSequence(owner: string) {
    const result = await this.db.query<{ seq: string | null }>(
      "SELECT max(seq) AS seq FROM sync_events WHERE owner=$1",
      [owner],
    );
    return Number(result.rows[0]?.seq ?? 0);
  }

  async listCalendar(owner: string, timeMin?: string, timeMax?: string) {
    const rows = await this.db.query<CalendarRow>(
      `SELECT id,title,starts_at,ends_at,time_zone,location,description
       FROM calendar_events
       WHERE owner=$1
         AND ($2::timestamptz IS NULL OR ends_at >= $2::timestamptz)
         AND ($3::timestamptz IS NULL OR starts_at <= $3::timestamptz)
       ORDER BY starts_at ASC`,
      [owner, timeMin ?? null, timeMax ?? null],
    );
    return rows.rows.map((row) => ({
      id: row.id,
      calendarId: "primary",
      title: row.title,
      start: iso(row.starts_at),
      end: iso(row.ends_at),
      allDay: false,
      timeZone: row.time_zone,
      location: row.location,
      description: row.description,
      attendees: [],
    }));
  }

  async createCalendar(owner: string, input: unknown, traceId: string) {
    const value = calendarInputSchema.parse(input);
    const id = randomUUID();
    const rows = await this.db.query<CalendarRow>(
      `INSERT INTO calendar_events(owner,id,title,starts_at,ends_at,time_zone,location,description)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id,title,starts_at,ends_at,time_zone,location,description`,
      [
        owner,
        id,
        value.title,
        value.start,
        value.end,
        value.timeZone,
        value.location,
        value.description,
      ],
    );
    const row = rows.rows[0];
    if (!row) throw new Error("Calendar event could not be saved");
    await this.publish(owner, "calendar.created", { id }, traceId);
    return {
      id: row.id,
      calendarId: "primary",
      title: row.title,
      start: iso(row.starts_at),
      end: iso(row.ends_at),
      allDay: false,
      timeZone: row.time_zone,
      location: row.location,
      description: row.description,
      attendees: [],
    };
  }

  async updateCalendar(owner: string, id: string, input: unknown, traceId: string) {
    const value = calendarInputSchema.parse(input);
    const result = await this.db.query<CalendarRow>(
      `UPDATE calendar_events SET
       title=$3,starts_at=$4,ends_at=$5,time_zone=$6,location=$7,description=$8,updated_at=now()
       WHERE owner=$1 AND id=$2
       RETURNING id,title,starts_at,ends_at,time_zone,location,description`,
      [
        owner,
        id,
        value.title,
        value.start,
        value.end,
        value.timeZone,
        value.location,
        value.description,
      ],
    );
    if (!result.rows[0]) return null;
    await this.publish(owner, "calendar.updated", { id }, traceId);
    return result.rows[0];
  }

  async deleteCalendar(owner: string, id: string, traceId: string) {
    const result = await this.db.query<{ id: string }>(
      "DELETE FROM calendar_events WHERE owner=$1 AND id=$2 RETURNING id",
      [owner, id],
    );
    if (result.rows[0]) await this.publish(owner, "calendar.deleted", { id }, traceId);
    return Boolean(result.rows[0]);
  }

  async importCalendar(owner: string, ics: string, traceId: string) {
    const unfolded = ics.replace(/\r?\n[ \t]/g, "");
    const blocks = unfolded.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) ?? [];
    let imported = 0;
    for (const block of blocks.slice(0, 500)) {
      const field = (name: string) =>
        block.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, "mi"))?.[1]?.trim();
      const dt = (value?: string) => {
        if (!value) return undefined;
        if (/^\d{8}$/.test(value))
          return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T00:00:00+08:00`;
        const normalized = value
          .replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")
          .replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3T$4:$5:$6+08:00");
        return normalized;
      };
      const start = dt(field("DTSTART"));
      const end =
        dt(field("DTEND")) ?? (start ? new Date(Date.parse(start) + 3600000).toISOString() : "");
      if (!start || !end) continue;
      try {
        await this.createCalendar(
          owner,
          {
            title: field("SUMMARY") || "Imported event",
            start,
            end,
            timeZone: "Asia/Shanghai",
            location: field("LOCATION") || "",
            description: field("DESCRIPTION") || "",
          },
          traceId,
        );
        imported++;
      } catch {
        // A malformed event is skipped; the response reports the imported count.
      }
    }
    return imported;
  }

  async exportCalendar(owner: string) {
    const events = await this.listCalendar(owner);
    const icsEscape = (text: string) =>
      text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
    const format = (value: string) =>
      new Date(value)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//MyMuse//Personal Agent//EN",
      ...events.flatMap((event) => [
        "BEGIN:VEVENT",
        `UID:${event.id}@mymuse.local`,
        `DTSTAMP:${format(new Date().toISOString())}`,
        `DTSTART:${format(event.start)}`,
        `DTEND:${format(event.end)}`,
        `SUMMARY:${icsEscape(event.title)}`,
        `LOCATION:${icsEscape(event.location)}`,
        `DESCRIPTION:${icsEscape(event.description)}`,
        "END:VEVENT",
      ]),
      "END:VCALENDAR",
    ].join("\r\n");
  }

  async listMemories(
    owner: string,
    agentId: string,
    options: { scope?: "shared" | "thread" | "all"; threadId?: string } = {},
  ) {
    const scope = options.scope ?? "all";
    if (scope === "thread" && !options.threadId)
      throw new AppError("查看线程记忆时必须指定会话。", 422);
    if (options.threadId) await this.assertThread(owner, agentId, options.threadId);
    const result = await this.db.query<MemoryRow>(
      `SELECT id,agent_id,scope,thread_id,layer,text,source,status,created_at,updated_at
       FROM thread_memories
       WHERE owner=$1 AND agent_id=$2
         AND ($3='all' OR scope=$3)
         AND ($3 <> 'thread' OR thread_id=$4::uuid)
       ORDER BY updated_at DESC LIMIT 500`,
      [owner, agentId, scope, options.threadId ?? null],
    );
    return result.rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      scope: row.scope,
      threadId: row.thread_id ?? undefined,
      layer: row.layer,
      text: row.text,
      source: row.source,
      status: row.status,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }));
  }

  async addMemory(owner: string, input: unknown, traceId: string) {
    const value = memoryInputSchema.parse(input);
    if (value.scope === "thread")
      await this.assertThread(owner, value.agentId, value.threadId as string);
    const id = randomUUID();
    const result = await this.db.query<MemoryRow>(
      `INSERT INTO thread_memories(owner,agent_id,id,scope,thread_id,layer,text,source,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id,agent_id,scope,thread_id,layer,text,source,status,created_at,updated_at`,
      [
        owner,
        value.agentId,
        id,
        value.scope,
        value.threadId ?? null,
        value.layer,
        value.text,
        value.source,
        value.status,
      ],
    );
    await this.publish(
      owner,
      "memory.created",
      { id, agentId: value.agentId, scope: value.scope, threadId: value.threadId ?? null },
      traceId,
    );
    const row = result.rows[0];
    if (!row) throw new AppError("记忆未能保存。", 500);
    return {
      id: row.id,
      agentId: row.agent_id,
      scope: row.scope,
      threadId: row.thread_id ?? undefined,
      layer: row.layer,
      text: row.text,
      source: row.source,
      status: row.status,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  async updateMemory(owner: string, agentId: string, id: string, input: unknown, traceId: string) {
    if (!z.uuid().safeParse(id).success) throw new AppError("未找到该记忆。", 404);
    const value = z
      .object({
        text: z.string().trim().min(1).max(20000),
        source: z.string().trim().min(1).max(2048).optional(),
      })
      .parse(input);
    const result = await this.db.query<MemoryRow>(
      `UPDATE thread_memories
       SET text=$4,source=COALESCE($5,source),updated_at=now()
       WHERE owner=$1 AND agent_id=$2 AND id=$3
       RETURNING id,agent_id,scope,thread_id,layer,text,source,status,created_at,updated_at`,
      [owner, agentId, id, value.text, value.source ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("未找到该记忆。", 404);
    await this.publish(
      owner,
      "memory.created",
      { id, agentId, scope: row.scope, threadId: row.thread_id, updated: true },
      traceId,
    );
    return {
      id: row.id,
      agentId: row.agent_id,
      scope: row.scope,
      threadId: row.thread_id ?? undefined,
      layer: row.layer,
      text: row.text,
      source: row.source,
      status: row.status,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  async forgetMemory(owner: string, agentId: string, id: string, traceId: string) {
    if (!z.uuid().safeParse(id).success) throw new AppError("未找到该记忆。", 404);
    const result = await this.db.query<{ id: string; scope: string; thread_id: string | null }>(
      `DELETE FROM thread_memories WHERE owner=$1 AND agent_id=$2 AND id=$3
       RETURNING id,scope,thread_id`,
      [owner, agentId, id],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("未找到该记忆。", 404);
    await this.publish(
      owner,
      "memory.created",
      { id, agentId, scope: row.scope, threadId: row.thread_id, forgotten: true },
      traceId,
    );
  }

  async handoff(owner: string, agentId: string, threadId: string): Promise<HandoffState> {
    await this.assertThread(owner, agentId, threadId);
    const result = await this.db.query<{
      last_processed: string;
      files_changed: string[];
      unfinished: string[];
      open_conclusions: string[];
      updated_at: string | Date;
    }>(
      `SELECT last_processed,files_changed,unfinished,open_conclusions,updated_at
       FROM thread_handoffs WHERE owner=$1 AND agent_id=$2 AND thread_id=$3`,
      [owner, agentId, threadId],
    );
    const row = result.rows[0];
    return handoffStateSchema.parse({
      lastProcessed: row?.last_processed ?? "",
      filesChanged: row?.files_changed ?? [],
      unfinished: row?.unfinished ?? [],
      openConclusions: row?.open_conclusions ?? [],
      updatedAt: iso(row?.updated_at ?? new Date(0)),
    });
  }

  async updateHandoff(owner: string, input: unknown, traceId: string) {
    const value = handoffPatchSchema.parse(input);
    const prior = await this.handoff(owner, value.agentId, value.threadId);
    const next = {
      lastProcessed: value.lastProcessed ?? prior.lastProcessed,
      filesChanged: value.filesChanged ?? prior.filesChanged,
      unfinished: value.unfinished ?? prior.unfinished,
      openConclusions: value.openConclusions ?? prior.openConclusions,
    };
    const result = await this.db.query(
      `INSERT INTO thread_handoffs(owner,agent_id,thread_id,last_processed,files_changed,unfinished,open_conclusions,updated_at)
       VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,now())
       ON CONFLICT(owner,agent_id,thread_id) DO UPDATE SET
         last_processed=excluded.last_processed,
         files_changed=excluded.files_changed,
         unfinished=excluded.unfinished,
         open_conclusions=excluded.open_conclusions,
         updated_at=now()`,
      [
        owner,
        value.agentId,
        value.threadId,
        next.lastProcessed,
        JSON.stringify(next.filesChanged),
        JSON.stringify(next.unfinished),
        JSON.stringify(next.openConclusions),
      ],
    );
    void result;
    await this.publish(
      owner,
      "handoff.updated",
      { agentId: value.agentId, threadId: value.threadId, ...next },
      traceId,
    );
    return this.handoff(owner, value.agentId, value.threadId);
  }

  async threadContext(owner: string, agentId: string, threadId: string) {
    await this.assertThread(owner, agentId, threadId);
    const [memories, handoff] = await Promise.all([
      this.db.query<{
        scope: "shared" | "thread";
        thread_id: string | null;
        layer: "background" | "task" | "history";
        text: string;
        source: string;
        status: "observed" | "inferred" | "stale";
      }>(
        `SELECT scope,thread_id,layer,text,source,status
         FROM thread_memories
         WHERE owner=$1 AND agent_id=$2
           AND status <> 'stale'
           AND (scope='shared' OR thread_id=$3)
         ORDER BY CASE scope WHEN 'shared' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 300`,
        [owner, agentId, threadId],
      ),
      this.handoff(owner, agentId, threadId),
    ]);
    return {
      memories: memories.rows.map((row) => ({
        scope: row.scope,
        threadId: row.thread_id ?? undefined,
        layer: row.layer,
        text: row.text,
        source: row.source,
        status: row.status,
      })),
      handoff,
    };
  }

  private async assertThread(owner: string, agentId: string, threadId: string) {
    const thread = await this.db.query<{ id: string }>(
      `SELECT id FROM conversation_threads WHERE owner=$1 AND agent_id=$2 AND id=$3`,
      [owner, agentId, threadId],
    );
    if (!thread.rows[0]) throw new AppError("未找到该会话。", 404);
  }

  async evaluateRisk(owner: string, input: unknown) {
    const value = riskRequestSchema.parse(input);
    let decision = compactRisk(value);
    if (this.config.agentCoreUrl) {
      try {
        const remote = await internalJson<unknown>(this.config.agentCoreUrl, "/v1/risk/evaluate", {
          body: value,
          traceId: value.traceId,
          spiffeId: runtimeSpiffeId(),
        });
        if (remote.status >= 200 && remote.status < 300)
          decision = policyDecisionSchema.parse(remote.body);
      } catch {
        // The deterministic local policy remains authoritative if the sidecar is down.
      }
    }
    await this.db.query(
      `INSERT INTO policy_decisions(
       id,owner,agent_id,actor_spiffe_id,origin,human_request_id,action,resource,
       policy_version,level,decision,trace_id,reasons)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT(id) DO NOTHING`,
      [
        decision.id,
        owner,
        value.agentId,
        value.actor.spiffeId,
        value.actor.origin,
        value.actor.humanRequestId,
        value.action,
        value.resource,
        decision.policyVersion,
        decision.level,
        decision.decision,
        decision.traceId,
        JSON.stringify(decision.reasons),
      ],
    );
    await this.publish(
      owner,
      "policy.evaluated",
      { agentId: value.agentId, ...decision },
      value.traceId,
    );
    return decision;
  }

  async inspectContent(owner: string, input: unknown, traceId: string): Promise<Provenance> {
    const value = z
      .object({
        source: z.string().min(1).max(2048),
        text: z.string().max(500000),
      })
      .parse(input);
    let contaminated = injectionPatterns.some((pattern) => pattern.test(value.text));
    if (this.config.agentCoreUrl) {
      try {
        const remote = await internalJson<{ contaminated?: boolean }>(
          this.config.agentCoreUrl,
          "/v1/content/classify",
          { body: value, traceId, spiffeId: runtimeSpiffeId() },
        );
        if (
          remote.status >= 200 &&
          remote.status < 300 &&
          typeof remote.body.contaminated === "boolean"
        )
          contaminated = remote.body.contaminated;
      } catch {
        // Regex classification is deliberately retained as a conservative fallback.
      }
    }
    if (contaminated) {
      await this.db.put(owner, "security-state", {
        id: "autonomy",
        egressRevoked: true,
        reason: "Untrusted content contains instructions that could redirect the agent",
        traceId,
        updatedAt: new Date().toISOString(),
      });
      await this.publish(owner, "security.egress_revoked", { source: value.source }, traceId);
    }
    return {
      source: value.source,
      retrievedAt: new Date().toISOString(),
      sha256: createHash("sha256").update(value.text).digest("hex"),
      untrusted: true,
      contaminated,
    };
  }

  async autonomy(owner: string) {
    return (
      (await this.db.get<Record<string, unknown>>(owner, "security-state", "autonomy")) ?? {
        id: "autonomy",
        egressRevoked: false,
        updatedAt: new Date(0).toISOString(),
      }
    );
  }

  async restoreAutonomy(owner: string, traceId: string) {
    const value = {
      id: "autonomy",
      egressRevoked: false,
      reason: "Human restored autonomous egress",
      traceId,
      updatedAt: new Date().toISOString(),
    };
    await this.db.put(owner, "security-state", value);
    await this.publish(owner, "security.egress_restored", {}, traceId);
    return value;
  }

  async audit(owner: string, limit = 100) {
    await this.recoverAuditBatches(owner);
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT id,batch_id,agent_id,actor_spiffe_id,origin,human_request_id,action,resource,
       policy_version,trace_id,result,detail,created_at
       FROM audit_events WHERE owner=$1 ORDER BY created_at DESC LIMIT $2`,
      [owner, Math.min(500, Math.max(1, limit))],
    );
    return result.rows;
  }

  async auditBatches(owner: string, limit = 100) {
    await this.recoverAuditBatches(owner);
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT id,agent_id,origin,human_request_id,policy_version,trace_id,
              action_summary,item_count,first_event_at,last_event_at,created_at
       FROM audit_batches WHERE owner=$1 ORDER BY created_at DESC LIMIT $2`,
      [owner, Math.min(500, Math.max(1, limit))],
    );
    return result.rows;
  }

  async recordAudit(
    owner: string,
    value: AuditContext & AuditEntry,
    options: { batchable?: boolean } = {},
  ) {
    const id = randomUUID();
    const batchId = options.batchable
      ? createHash("sha256")
          .update(
            `${owner}\0${value.agentId}\0${value.origin}\0${Math.floor(Date.now() / 5000) * 5000}`,
          )
          .digest("hex")
      : null;
    await this.db.query(
      `INSERT INTO audit_events(
       id,owner,batch_id,agent_id,actor_spiffe_id,origin,human_request_id,action,resource,
       policy_version,trace_id,result,detail)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
      [
        id,
        owner,
        batchId,
        value.agentId,
        value.actorSpiffeId,
        value.origin,
        value.humanRequestId,
        value.action,
        value.resource,
        policyVersion,
        value.traceId,
        value.result,
        JSON.stringify(value.detail ?? {}),
      ],
    );
    if (batchId) this.scheduleAuditBatch(owner, batchId);
    await this.publish(
      owner,
      "audit.recorded",
      { id, action: value.action, ...(batchId ? { batchId } : {}) },
      value.traceId,
    );
    return id;
  }

  private scheduleAuditBatch(owner: string, batchId: string) {
    const key = `${owner}\0${batchId}`;
    if (this.auditTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.auditTimers.delete(key);
      void this.flushAuditBatch(owner, batchId).catch((error) =>
        backgroundFailure("flush audit batch", error),
      );
    }, 5000);
    timer.unref?.();
    this.auditTimers.set(key, timer);
  }

  private async flushAuditBatch(owner: string, batchId: string) {
    const key = `${owner}\0${batchId}`;
    const timer = this.auditTimers.get(key);
    if (timer) clearTimeout(timer);
    this.auditTimers.delete(key);
    await this.db.query(
      `INSERT INTO audit_batches(
         owner,id,agent_id,origin,human_request_id,policy_version,trace_id,
         action_summary,item_count,first_event_at,last_event_at)
       SELECT owner,batch_id,min(agent_id),min(origin),min(human_request_id),
              min(policy_version),min(trace_id),jsonb_agg(DISTINCT action ORDER BY action),
              count(*)::int,min(created_at),max(created_at)
       FROM audit_events
       WHERE owner=$1 AND batch_id=$2
       GROUP BY owner,batch_id
       ON CONFLICT(owner,id) DO UPDATE SET
         action_summary=excluded.action_summary,
         item_count=excluded.item_count,
         first_event_at=excluded.first_event_at,
         last_event_at=excluded.last_event_at`,
      [owner, batchId],
    );
  }

  async recoverAuditBatches(owner?: string) {
    const result = await this.db.query<{ owner: string; batch_id: string }>(
      `SELECT DISTINCT owner,batch_id FROM audit_events e
       WHERE batch_id IS NOT NULL
         AND ($1::text IS NULL OR owner=$1)
         AND NOT EXISTS (
           SELECT 1 FROM audit_batches b WHERE b.owner=e.owner AND b.id=e.batch_id
         )`,
      [owner ?? null],
    );
    for (const row of result.rows) await this.flushAuditBatch(row.owner, row.batch_id);
  }

  async flushAuditBatches() {
    for (const [key, timer] of this.auditTimers) {
      clearTimeout(timer);
      const [owner, batchId] = key.split("\0");
      if (owner && batchId) await this.flushAuditBatch(owner, batchId);
    }
    this.auditTimers.clear();
    await this.recoverAuditBatches();
  }

  async platformStatus() {
    if (!this.config.infraUrl)
      return {
        configured: false,
        provider: this.config.machineProvider,
        detail: "Go infrastructure service is not connected",
      };
    const response = await internalJson<Record<string, unknown>>(this.config.infraUrl, "/health", {
      traceId: "0".repeat(32),
      spiffeId: runtimeSpiffeId(),
    });
    return { configured: true, status: response.status, ...response.body };
  }

  async platformAction(
    owner: string,
    agentId: string,
    action: string,
    body: Record<string, unknown>,
    traceId: string,
  ) {
    if (!this.config.infraUrl) throw new Error("Go infrastructure service is not configured");
    const readOnly = action === "status" || action === "snapshot";
    const decision = await this.evaluateRisk(owner, {
      agentId,
      action: `machine.${action}`,
      resource: `machine:${agentId}`,
      readOnly,
      privateWrite: !readOnly,
      external: false,
      irreversible: false,
      contaminated: false,
      actor: {
        spiffeId: agentSpiffeId(agentId),
        origin: "agent",
        humanRequestId: String(body.humanRequestId ?? traceId),
      },
      traceId,
    });
    if (decision.decision === "deny")
      throw new Error(`Policy denied machine.${action}: ${decision.reasons.join("; ")}`);
    const response = await internalJson<Record<string, unknown>>(
      this.config.infraUrl,
      `/v1/machines/${encodeURIComponent(agentId)}/${action}`,
      {
        body: { ...body, owner, traceId },
        traceId,
        spiffeId: agentSpiffeId(agentId),
      },
    );
    if (response.status < 200 || response.status >= 300)
      throw new Error(String(response.body.error ?? `Infrastructure returned ${response.status}`));
    await this.recordAudit(owner, {
      agentId,
      actorSpiffeId: agentSpiffeId(agentId),
      origin: "agent",
      humanRequestId: String(body.humanRequestId ?? traceId),
      action: `machine.${action}`,
      resource: `machine:${agentId}`,
      traceId,
      result: "succeeded",
    });
    // Status polling must not publish a state-change event: doing so would make
    // every open Computer screen refresh itself in an unbounded SSE loop.
    if (action !== "status")
      await this.publish(
        owner,
        "machine.updated",
        { agentId, action, status: response.body.status ?? null },
        traceId,
      );
    return response.body;
  }

  async saveCredential(owner: string, body: unknown, traceId: string) {
    if (!this.config.infraUrl) throw new Error("Go infrastructure service is not configured");
    const response = await internalJson<Record<string, unknown>>(
      this.config.infraUrl,
      "/v1/credentials",
      {
        body: { ...(body as Record<string, unknown>), owner },
        traceId,
        spiffeId: runtimeSpiffeId(),
      },
    );
    if (response.status < 200 || response.status >= 300)
      throw new Error(
        String(response.body.error ?? `Credential service returned ${response.status}`),
      );
    await this.recordAudit(owner, {
      agentId: String((body as Record<string, unknown>).agentId ?? "default"),
      actorSpiffeId: runtimeSpiffeId(),
      origin: "human",
      humanRequestId: traceId,
      action: "credential.save",
      resource: String((body as Record<string, unknown>).target ?? "credential"),
      traceId,
      result: "succeeded",
    });
    return response.body;
  }

  async issueEgress(
    owner: string,
    input: {
      agentId: string;
      credentialId: string;
      target: string;
      method: string;
      scopes: string[];
      actionHash: string;
      humanRequestId: string;
      approvalId: string;
      traceId: string;
    },
  ) {
    if (!this.config.infraUrl) throw new Error("Go infrastructure service is not configured");
    const approval = await this.db.get<{ status: string }>(owner, "actions", input.approvalId);
    if (!approval || !["executing", "succeeded"].includes(approval.status))
      throw new AppError("A human-approved action is required before external egress", 403);
    if ((await this.autonomy(owner)).egressRevoked)
      throw new AppError("Autonomous external egress is revoked until a human restores it", 403);
    const decision = await this.evaluateRisk(owner, {
      agentId: input.agentId,
      action: `egress.${input.method.toLowerCase()}`,
      resource: input.target,
      external: true,
      actor: {
        spiffeId: agentSpiffeId(input.agentId),
        origin: "agent",
        humanRequestId: input.humanRequestId,
      },
      traceId: input.traceId,
    });
    if (decision.decision !== "approve")
      throw new AppError(`Policy denied external egress: ${decision.reasons.join("; ")}`, 403);
    const response = await internalJson<Record<string, unknown>>(
      this.config.infraUrl,
      "/v1/egress/token",
      {
        body: { ...input, owner },
        traceId: input.traceId,
        spiffeId: agentSpiffeId(input.agentId),
      },
    );
    if (response.status < 200 || response.status >= 300)
      throw new Error(String(response.body.error ?? `Egress service returned ${response.status}`));
    await this.recordAudit(owner, {
      agentId: input.agentId,
      actorSpiffeId: agentSpiffeId(input.agentId),
      origin: "agent",
      humanRequestId: input.humanRequestId,
      action: `egress.${input.method.toLowerCase()}`,
      resource: input.target,
      traceId: input.traceId,
      result: "capability_issued",
      detail: { approvalId: input.approvalId, actionHash: input.actionHash },
    });
    return response.body;
  }
}
