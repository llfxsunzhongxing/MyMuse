import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { type ChatThreadService, ThreadRevisionConflict } from "./chat-threads.ts";

const trace = (header?: string) => header?.split("-")[1] || randomUUID();

export function chatThreadRoutes(threads: ChatThreadService) {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.get("/", async (c) => {
    const query = z
      .object({
        archived: z.enum(["true", "false"]).optional(),
        cursor: z.string().max(2048).optional(),
        limit: z.coerce.number().int().min(1).max(50).optional(),
      })
      .parse(c.req.query());
    return c.json(
      await threads.list(c.get("owner"), {
        archived: query.archived === "true",
        cursor: query.cursor,
        limit: query.limit,
        traceId: trace(c.req.header("traceparent")),
      }),
    );
  });
  app.post("/", async (c) => {
    const body = z
      .object({ name: z.string().trim().min(1).max(80).optional() })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(
      await threads.create(c.get("owner"), body, trace(c.req.header("traceparent"))),
      201,
    );
  });
  app.get("/:id", async (c) => c.json(await threads.get(c.get("owner"), c.req.param("id"))));
  app.patch("/:id", async (c) =>
    c.json(
      await threads.patch(
        c.get("owner"),
        c.req.param("id"),
        await c.req.json(),
        trace(c.req.header("traceparent")),
      ),
    ),
  );
  app.get("/:id/messages", async (c) =>
    c.json(await threads.snapshot(c.get("owner"), c.req.param("id"))),
  );
  app.put("/:id/messages", async (c) => {
    const body = z
      .object({
        messages: z.array(z.unknown()).max(1000),
        expectedRevision: z.number().int().nonnegative(),
      })
      .parse(await c.req.json());
    try {
      const thread = await threads.saveMessages(
        c.get("owner"),
        c.req.param("id"),
        body,
        trace(c.req.header("traceparent")),
      );
      return c.json({ ok: true, thread });
    } catch (error) {
      if (error instanceof ThreadRevisionConflict)
        return c.json({ error: error.message, revision: error.currentRevision }, 409);
      throw error;
    }
  });
  return app;
}
