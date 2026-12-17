import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type { AgentIdentity } from "../../../../packages/domain/src/agent.ts";
import {
  createTaskSchema,
  taskHandoffRequestSchema,
} from "../../../../packages/domain/src/agent.ts";
import { AppError } from "../errors.ts";
import { updateNotice, visibleNotifications } from "../followup.ts";
import { coordinate } from "./goal-coordination.ts";
import { loadGoal, previewSchedule, rescheduleGoal, reviewGoal } from "./goal-review.ts";
import type { AgentService } from "./service.ts";

const text = z.string().trim().min(1).max(4000);
const memorySchema = z.object({
  text,
  source: z.string().trim().min(1).max(200).optional(),
  scope: z.enum(["shared", "thread"]).default("thread"),
  threadId: z.uuid().optional(),
});
const goalPatchSchema = z.object({
  important: z.boolean().optional(),
  status: z.enum(["active", "paused", "completed"]).optional(),
  milestones: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(200),
        done: z.boolean(),
      }),
    )
    .max(100)
    .optional(),
});

export function agentRoutes(service: AgentService): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.get("/", async (c) => c.json(await service.snapshot(c.get("owner"))));
  app.post("/tasks", async (c) => {
    const { requestId, ...input } = createTaskSchema
      .extend({ requestId: z.string().min(1).max(200).optional() })
      .parse(await c.req.json());
    return c.json(await service.createTask(c.get("owner"), input, requestId), 201);
  });
  app.get("/tasks/:id", async (c) =>
    c.json(await service.detail(c.get("owner"), c.req.param("id"))),
  );
  app.post("/tasks/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "cancel", "retry"]) })
      .parse(await c.req.json());
    return c.json(await service.control(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/tasks/:id/handoff", async (c) =>
    c.json(
      await service.handoffTask(
        c.get("owner"),
        c.req.param("id"),
        taskHandoffRequestSchema.parse(await c.req.json()),
      ),
    ),
  );
  app.post("/tasks/:id/input", async (c) => {
    const body = z
      .object({
        answer: z.string().trim().min(1).max(12000),
        fields: z
          .record(z.string().min(1).max(300), z.union([z.string().max(12000), z.boolean()]))
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.answer(c.get("owner"), c.req.param("id"), body.answer, body.fields),
    );
  });
  app.post("/planning/preview", async (c) =>
    c.json(await coordinate(service, c.get("owner"), await c.req.json(), false)),
  );
  app.post("/planning/confirm", async (c) =>
    c.json(await coordinate(service, c.get("owner"), await c.req.json(), true)),
  );
  app.post("/goals", async (c) =>
    c.json(await service.createGoal(c.get("owner"), await c.req.json()), 201),
  );
  app.get("/goals/:id/review", async (c) =>
    c.json(reviewGoal(await loadGoal(service.db, c.get("owner"), c.req.param("id")))),
  );
  app.post("/goals/:id/schedule/preview", async (c) =>
    c.json(
      await previewSchedule(
        service.db,
        c.get("owner"),
        c.req.param("id"),
        await c.req.json(),
        service,
      ),
    ),
  );
  app.post("/goals/:id/schedule", async (c) =>
    c.json(
      await rescheduleGoal(
        service.db,
        c.get("owner"),
        c.req.param("id"),
        await c.req.json(),
        service,
      ),
    ),
  );
  app.post("/goals/:id", async (c) => {
    const body = goalPatchSchema.parse(await c.req.json());
    return c.json(await service.updateGoal(c.get("owner"), c.req.param("id"), body));
  });
  app.post("/goals/:id/milestones/:milestoneId", async (c) => {
    const { done } = z.object({ done: z.boolean() }).parse(await c.req.json());
    return c.json(
      await service.setMilestoneDone(
        c.get("owner"),
        c.req.param("id"),
        c.req.param("milestoneId"),
        done,
      ),
    );
  });
  app.post("/monitors", async (c) =>
    c.json(await service.createMonitor(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/monitors/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "stop", "check"]) })
      .parse(await c.req.json());
    return c.json(await service.controlMonitor(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/ideas/refresh", async (c) => c.json(await service.refreshIdeas(c.get("owner"))));
  app.post("/ideas/:id", async (c) => {
    const body = z
      .object({
        action: z.enum(["accept", "dismiss"]),
        prompt: z.string().trim().min(1).max(12000).optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.decideIdea(c.get("owner"), c.req.param("id"), body.action, body.prompt),
    );
  });
  app.post("/memories", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const owner = c.get("owner");
    const threadId =
      body.scope === "shared"
        ? undefined
        : (body.threadId ??
          (
            await service.db.query<{ id: string }>(
              `SELECT id FROM conversation_threads
               WHERE owner=$1 AND agent_id='default' AND is_main`,
              [owner],
            )
          ).rows[0]?.id);
    if (body.scope === "thread" && !threadId) throw new AppError("请先创建主对话。", 409);
    if (!service.platform) throw new AppError("记忆服务暂不可用。", 503);
    return c.json(
      await service.platform.addMemory(
        owner,
        {
          agentId: "default",
          scope: body.scope,
          threadId,
          layer: body.scope === "shared" ? "background" : "task",
          text: body.text,
          source: body.source ?? "You",
          status: "observed",
        },
        randomUUID(),
      ),
      201,
    );
  });
  app.post("/memories/:id", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    if (!service.platform) throw new AppError("记忆服务暂不可用。", 503);
    return c.json(
      await service.platform.updateMemory(
        c.get("owner"),
        "default",
        c.req.param("id"),
        body,
        randomUUID(),
      ),
    );
  });
  app.post("/memories/:id/forget", async (c) => {
    if (!service.platform) throw new AppError("记忆服务暂不可用。", 503);
    await service.platform.forgetMemory(c.get("owner"), "default", c.req.param("id"), randomUUID());
    return c.json({ ok: true });
  });
  app.post("/identity", async (c) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        tone: z.enum(["warm", "concise", "thoughtful"]),
        avatar: z.enum(["sky", "sand", "lilac"]).optional(),
        showChatUpdates: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    await service.ensure(owner);
    const identity = await service.db.compareAndSwap<AgentIdentity>(
      owner,
      "agent-settings",
      "identity",
      {},
      body,
    );
    if (!identity) throw new AppError("Agent identity changed; refresh and try again", 409);
    return c.json(identity);
  });
  app.get("/notifications", async (c) =>
    c.json(await visibleNotifications(service.db, c.get("owner"))),
  );
  app.post("/notifications/:id/delegate", async (c) => {
    const { version } = z
      .object({ version: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(await c.req.json());
    return c.json(await service.delegateReview(c.get("owner"), c.req.param("id"), version));
  });
  app.post("/tasks/:id/confirm-milestone", async (c) => {
    z.object({ confirm: z.literal(true) })
      .strict()
      .parse(await c.req.json());
    return c.json(await service.confirmReviewResult(c.get("owner"), c.req.param("id")));
  });
  app.post("/notifications/:id/feedback", async (c) => {
    const { feedback } = z
      .object({ feedback: z.enum(["delivered", "dismissed", "replied", "mute", "resume"]) })
      .parse(await c.req.json());
    return c.json(await updateNotice(service.db, c.get("owner"), c.req.param("id"), feedback));
  });
  app.post("/notifications/:id/read", async (c) =>
    c.json(await updateNotice(service.db, c.get("owner"), c.req.param("id"), "read")),
  );
  app.post("/sample-page", async (c) => {
    if (service.config.mode !== "sample") throw new AppError("Not found", 404);
    const body = z.object({ text: z.string().max(100000) }).parse(await c.req.json());
    await service.db.put(c.get("owner"), "sample-pages", { id: "availability", text: body.text });
    return c.json({ ok: true });
  });
  return app;
}
