import { expandQuestion } from "./memory-vocabulary.ts";
import "./config.ts";
import { randomUUID } from "node:crypto";
import { MessageSchema } from "@ag-ui/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  calendarRangeSchema,
  emailDraftSchema,
  proposalSchema,
} from "../../../packages/domain/src/index.ts";
import { ActionService } from "./actions.ts";
import { agentConfigured, makeRuntime } from "./agent.ts";
import { createAuth } from "./auth.ts";
import { BrowserService } from "./browser.ts";
import { chatThreadRoutes } from "./chat-routes.ts";
import { ChatThreadService, ThreadRevisionConflict } from "./chat-threads.ts";
import { commitment } from "./commitment.ts";
import { ComputerService, type DockerRunner, resolveComputerDeployment } from "./computer.ts";
import { computerRoutes } from "./computer-routes.ts";
import { assertApiDeploymentConfig, type Config } from "./config.ts";
import type { Store } from "./db.ts";
import {
  egressIssueSchema,
  prepareEgressApproval,
  reviewEgressApproval,
} from "./egress-approval.ts";
import { requireAutonomousEgress } from "./engine/external-content.ts";
import { agentRoutes } from "./engine/routes.ts";
import { AgentService } from "./engine/service.ts";
import { AppError } from "./errors.ts";
import { Files } from "./files.ts";
import { GoogleAuth } from "./google-auth.ts";
import { mobilePersonalView, mobileRead } from "./mobile-memory.ts";
import { change, personalView, remember, reviewInput, reviewMemory } from "./personal.ts";
import { PlatformService, policyVersion } from "./platform.ts";
import { pushSettings } from "./push.ts";
import { rateLimit } from "./rate-limit.ts";
import { reviewSent } from "./sent-insights.ts";
import { runtimeSpiffeId } from "./service-client.ts";
import { suggest } from "./suggest.ts";
import { WorkspaceService } from "./workspace.ts";

export async function createApp(
  db: Store,
  config: Config,
  options: { docker?: DockerRunner } = {},
) {
  assertApiDeploymentConfig(config);
  await resolveComputerDeployment(config);
  const auth = await createAuth(db, config),
    files = new Files(db, config, auth),
    google = new GoogleAuth(db, config),
    workspace = new WorkspaceService(db, config, files, google);
  const platform = new PlatformService(db, config);
  await platform.recoverAuditBatches();
  const actions = new ActionService(db, {
    execute: async (owner, input, connectionId, targetVersion, beforeWrite) => {
      if (input.kind === "calendar.create" && !connectionId) {
        const event = await platform.createCalendar(owner, input.data, randomUUID());
        return `Saved to local calendar · ${event.id}`;
      }
      return workspace.execute(owner, input, connectionId, targetVersion, beforeWrite);
    },
    prepare: (owner, input, connectionId) => workspace.prepare(owner, input, connectionId),
    connected: (owner) => workspace.connected(owner),
    connection: (owner) => workspace.connection(owner),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config, options.docker);
  const threads = new ChatThreadService(db, platform.publishSync.bind(platform));
  const agent = new AgentService(
    db,
    config,
    workspace,
    files,
    actions,
    browser,
    computer,
    platform,
  );
  const runtime = makeRuntime(config, agent, auth);
  const app = new Hono<{ Variables: { owner: string } }>();
  // Generic HTTP auditing is production behavior. Embedded test databases run the
  // full suite in parallel and use dedicated audit tests to avoid write contention.
  const auditSensitiveHttp =
    process.env.MYMUSE_EMBEDDED_DB !== "true" || process.env.MYMUSE_AUDIT_HTTP === "true";
  const origins = new Set([...config.allowedOrigins, new URL(config.publicUrl).origin]);
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && !origins.has(origin)) return c.json({ error: "Origin is not allowed" }, 403);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use(
    "*",
    cors({
      origin: (origin) => (origins.has(origin) ? origin : undefined),
      allowHeaders: ["Content-Type", "Authorization", "traceparent", "X-Trace-Id"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  app.use(
    "*",
    bodyLimit({
      maxSize: 12 * 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large; PDFs must be 10 MB or smaller" }, 413),
    }),
  );
  app.use("/api/*", rateLimit(Boolean(config.trustProxy), { maxRequests: config.rateLimitMax }));
  app.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json({ error: error.issues.map((i) => i.message).join("; ") }, 422);
    if (error instanceof AppError) return c.json({ error: error.message }, error.status);
    if (error.name === "PdfError" || error.name === "RecurringEventError")
      return c.json({ error: error.message }, 422);
    if (error instanceof SyntaxError) return c.json({ error: "Invalid request data" }, 400);
    // Provider and document errors are useful, but raw stack traces and token-bearing responses are not.
    console.error(`[MyMuse] ${error.name}`);
    return c.json(
      {
        error:
          error.name === "PdfError" || error.name === "GoogleApiError"
            ? error.message
            : "Request failed. Check the server setup and try again.",
      },
      502,
    );
  });
  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      mode: config.mode,
      agentConfigured: agentConfigured(config),
      browserConfigured: Boolean(config.workerUrl && config.workerToken),
      machineProvider: config.machineProvider,
      infrastructureConfigured: Boolean(config.infraUrl),
    }),
  );
  let loginWindow = 0,
    loginAttempts = 0;
  app.post("/api/session", async (c) => {
    if (Date.now() - loginWindow > 60000) {
      loginWindow = Date.now();
      loginAttempts = 0;
    }
    if (++loginAttempts > 30)
      throw new AppError("Too many sign-in attempts. Try again in a minute.", 429);
    const body = z.object({ accessKey: z.string().optional() }).parse(await c.req.json());
    const session = await auth.session(body.accessKey);
    await workspace.ensureSample("local-user", actions);
    await agent.ensure("local-user");
    if (config.mode === "sample") await agent.refreshIdeas("local-user");
    return c.json(session);
  });
  app.get("/api/google/callback", async (c) => {
    if (c.req.query("error"))
      return c.html("<h1>Google connection cancelled</h1><p>You can return to MyMuse.</p>", 400);
    const state = c.req.query("state"),
      code = c.req.query("code");
    if (!state || !code) throw new AppError("Google callback is incomplete");
    await google.callback(state, code);
    return c.html(
      "<h1>Google is connected</h1><p>Return to MyMuse and refresh your workspace.</p>",
    );
  });
  app.use("/api/*", async (c, next) => {
    // A signed URL grants only the requests its page makes: reads, and the console's input.
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    const signedRoute =
      (method === "GET" &&
        /^\/api\/files\/[^/]+\/content$|^\/api\/browsers\/[^/]+\/(?:preview|console)$/.test(
          c.req.path,
        )) ||
      (method === "POST" && /^\/api\/browsers\/[^/]+\/console$/.test(c.req.path));
    const owner =
      signedRoute && c.req.query("signature")
        ? auth.verify(new URL(c.req.url))
        : await auth.owner(c.req.header("authorization"));
    c.set("owner", owner);
    await next();
  });
  app.use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return next();
    if (!auditSensitiveHttp) return next();
    const path = c.req.path;
    const preAudited =
      /^\/api\/platform\/machines\/[^/]+\/[^/]+$/.test(path) ||
      path === "/api/security/credentials" ||
      path === "/api/security/credentials/revoke" ||
      path === "/api/security/egress/token";
    try {
      await next();
    } finally {
      if (!preAudited) {
        const traceId = traceIdFrom(c.req.header("traceparent"));
        await platform
          .recordAudit(
            c.get("owner"),
            {
              agentId: "default",
              actorSpiffeId: runtimeSpiffeId(),
              origin: "human",
              humanRequestId: traceId,
              action: `api.${method.toLowerCase()}`,
              resource: path,
              traceId,
              result: c.res.status >= 400 ? `http_${c.res.status}` : "succeeded",
              detail: { method, path, status: c.res.status },
            },
            {
              batchable: !(
                path.startsWith("/api/security/") ||
                path.startsWith("/api/actions/") ||
                path === "/api/actions"
              ),
            },
          )
          .catch(() => {});
      }
    }
  });
  app.delete("/api/session", async (c) => {
    await auth.revoke(c.req.header("authorization"));
    return c.json({ ok: true });
  });
  app.get("/api/workspace", async (c) => {
    const [snapshot, reachable] = await Promise.all([
      workspace.snapshot(c.get("owner"), c.req.query("q")),
      browser.reachable(),
    ]);
    snapshot.browsers = snapshot.browsers.map((s) => browser.decorate(c.get("owner"), s));
    // A configured worker that does not answer is offline, not ready.
    snapshot.connections = snapshot.connections.map((connection) =>
      connection.id === "browser" && connection.status === "connected" && !reachable
        ? { ...connection, status: "unavailable" }
        : connection,
    );
    return c.json(snapshot);
  });
  app.route("/api/agent", agentRoutes(agent));
  app.route("/api/computer", computerRoutes(computer, files));
  app.route("/api/chat/threads", chatThreadRoutes(threads));
  app.get("/api/sync", async (c) => {
    const owner = c.get("owner");
    let cursor = Math.max(0, Number(c.req.query("after") ?? 0));
    let heartbeat = 0;
    return streamSSE(
      c,
      async (stream) => {
        stream.onAbort(() => {
          heartbeat = Date.now();
        });
        await stream.writeSSE({
          event: "ready",
          data: JSON.stringify({ cursor: await platform.currentSequence(owner) }),
        });
        while (!stream.aborted && !stream.closed) {
          const events = await platform.syncSince(owner, cursor);
          for (const event of events) {
            cursor = event.sequence;
            await stream.writeSSE({
              event: "sync",
              id: String(event.sequence),
              data: JSON.stringify(event),
            });
          }
          if (Date.now() - heartbeat >= 15000) {
            heartbeat = Date.now();
            await stream.writeSSE({
              event: "heartbeat",
              data: JSON.stringify({ cursor, at: new Date().toISOString() }),
            });
          }
          await stream.sleep(1000);
        }
      },
      async (_error, stream) => {
        if (!stream.closed)
          await stream.writeSSE({
            event: "error",
            data: JSON.stringify({ error: "Sync stream failed" }),
          });
      },
    );
  });
  app.get("/api/state", async (c) => {
    const owner = c.get("owner");
    const [cursor, autonomy] = await Promise.all([
      platform.currentSequence(owner),
      platform.autonomy(owner),
    ]);
    return c.json({ cursor, autonomy });
  });
  app.get("/api/calendars", async (c) =>
    c.json([
      {
        id: "primary",
        summary: "MyMuse calendar",
        timeZone: process.env.MYMUSE_TIME_ZONE || "Asia/Shanghai",
        primary: true,
      },
    ]),
  );
  app.get("/api/calendar/events", async (c) => {
    const query = z
      .object({
        timeMin: z.iso.datetime({ offset: true }).optional(),
        timeMax: z.iso.datetime({ offset: true }).optional(),
      })
      .parse(c.req.query());
    if (query.timeMin && query.timeMax) calendarRangeSchema.parse(query);
    return c.json(await platform.listCalendar(c.get("owner"), query.timeMin, query.timeMax));
  });
  app.post("/api/calendar/events", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.createCalendar(c.get("owner"), await c.req.json(), traceId), 201);
  });
  app.put("/api/calendar/events/:id", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    const event = await platform.updateCalendar(
      c.get("owner"),
      c.req.param("id"),
      await c.req.json(),
      traceId,
    );
    return event ? c.json(event) : c.json({ error: "Calendar event not found" }, 404);
  });
  app.delete("/api/calendar/events/:id", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return (await platform.deleteCalendar(c.get("owner"), c.req.param("id"), traceId))
      ? c.json({ ok: true })
      : c.json({ error: "Calendar event not found" }, 404);
  });
  app.post("/api/calendar/import", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    const body = z.object({ ics: z.string().min(15).max(2_000_000) }).parse(await c.req.json());
    return c.json({ imported: await platform.importCalendar(c.get("owner"), body.ics, traceId) });
  });
  app.get("/api/calendar/export", async (c) => {
    c.header("Content-Type", "text/calendar; charset=utf-8");
    c.header("Content-Disposition", 'attachment; filename="mymuse-calendar.ics"');
    return c.body(await platform.exportCalendar(c.get("owner")));
  });
  app.get("/api/personal", async (c) =>
    c.json(await personalView(db, c.get("owner"), c.req.query())),
  );
  app.get("/api/personal/mobile", async (c) =>
    c.json(await mobilePersonalView(db, c.get("owner"), c.req.query())),
  );
  app.post("/api/personal/read", async (c) =>
    c.json(
      await mobileRead(
        db,
        c.get("owner"),
        await c.req.json(),
        config.agentCoreUrl,
        c.req.raw.signal,
      ),
    ),
  );
  app.get("/api/personal/push", async (c) =>
    c.json(await pushSettings(db, c.get("owner"), config.encryptionKey)),
  );
  app.post("/api/personal/push", async (c) =>
    c.json(await pushSettings(db, c.get("owner"), config.encryptionKey, await c.req.json())),
  );
  app.post("/api/personal/commitment", async (c) => {
    const owner = c.get("owner");
    const result = await commitment(agent, owner, await c.req.json());
    if (result.revision && !result.replayed)
      await platform.publishSync(
        owner,
        "memory.created",
        { agentId: "default", revision: result.revision },
        randomUUID(),
      );
    return c.json(result);
  });
  app.post("/api/personal/sent-review", async (c) => {
    z.object({ confirm: z.literal(true) }).parse(await c.req.json());
    return c.json(
      await reviewSent(
        db,
        workspace,
        platform,
        c.get("owner"),
        traceIdFrom(c.req.header("traceparent")),
      ),
    );
  });
  app.post("/api/personal/suggest", async (c) => {
    const raw = await c.req.json();
    if (raw?.semantic === true) await requireAutonomousEgress(platform, c.get("owner"));
    const owner = c.get("owner");
    return c.json(
      await suggest(db, owner, raw, config.agentCoreUrl, async (question) => {
        await requireAutonomousEgress(platform, owner);
        return expandQuestion(question);
      }),
    );
  });
  app.post("/api/personal/review", async (c) => {
    const owner = c.get("owner");
    const input = reviewInput.parse(await c.req.json());
    const result = await reviewMemory(db, owner, input);
    await platform.publishSync(
      owner,
      "memory.created",
      { agentId: input.agentId, revision: result.revision },
      randomUUID(),
    );
    return c.json(result);
  });
  app.post("/api/personal", async (c) => {
    const owner = c.get("owner");
    const input = change.parse(await c.req.json());
    const fact = await remember(db, owner, input);
    await platform.publishSync(
      owner,
      "memory.created",
      { agentId: input.agentId, revision: fact.revision },
      randomUUID(),
    );
    return c.json(fact, 201);
  });
  app.get("/api/memory", async (c) => {
    const agentId = z.string().min(1).default("default").parse(c.req.query("agentId"));
    const scope = z.enum(["shared", "thread", "all"]).default("all").parse(c.req.query("scope"));
    const threadId = z.uuid().optional().parse(c.req.query("threadId"));
    const main =
      scope === "thread" || scope === "all"
        ? await threads.ensureMain(
            c.get("owner"),
            traceIdFrom(c.req.header("traceparent")),
            agentId,
            false,
          )
        : undefined;
    const handoffThreadId = threadId ?? main?.id;
    return c.json({
      memories: await platform.listMemories(c.get("owner"), agentId, { scope, threadId }),
      handoff: handoffThreadId
        ? await platform.handoff(c.get("owner"), agentId, handoffThreadId)
        : {
            lastProcessed: "",
            filesChanged: [],
            unfinished: [],
            openConclusions: [],
            updatedAt: new Date(0).toISOString(),
          },
    });
  });
  app.post("/api/memory", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.addMemory(c.get("owner"), await c.req.json(), traceId), 201);
  });
  app.patch("/api/memory/handoff", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.updateHandoff(c.get("owner"), await c.req.json(), traceId));
  });
  app.post("/api/security/risk", async (c) =>
    c.json(await platform.evaluateRisk(c.get("owner"), await c.req.json())),
  );
  app.post("/api/security/content", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.inspectContent(c.get("owner"), await c.req.json(), traceId));
  });
  app.get("/api/security", async (c) =>
    c.json({
      autonomy: await platform.autonomy(c.get("owner")),
      audit: await platform.audit(c.get("owner"), Number(c.req.query("limit") ?? 100)),
      auditBatches: await platform.auditBatches(
        c.get("owner"),
        Number(c.req.query("limit") ?? 100),
      ),
      policyVersion,
      machineProvider: config.machineProvider,
    }),
  );
  app.post("/api/security/autonomy/restore", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.restoreAutonomy(c.get("owner"), traceId));
  });
  app.post("/api/security/credentials", async (c) => {
    const traceId = c.req.header("traceparent")?.split("-")[1] || randomUUID();
    return c.json(await platform.saveCredential(c.get("owner"), await c.req.json(), traceId), 201);
  });
  app.post("/api/security/credentials/revoke", async (c) => {
    const traceId = traceIdFrom(c.req.header("traceparent"));
    const input = z
      .object({ agentId: z.string().min(1).max(64), credentialId: z.string().uuid() })
      .parse(await c.req.json());
    return c.json(await platform.revokeCredential(c.get("owner"), input, traceId));
  });
  app.post("/api/security/egress/approvals", async (c) => {
    const traceId = traceIdFrom(c.req.header("traceparent"));
    return c.json(
      await prepareEgressApproval(db, c.get("owner"), await c.req.json(), traceId),
      201,
    );
  });
  app.post("/api/security/egress/approvals/:id/review", async (c) =>
    c.json(await reviewEgressApproval(db, c.get("owner"), c.req.param("id"), await c.req.json())),
  );
  app.post("/api/security/egress/token", async (c) => {
    const traceId = traceIdFrom(c.req.header("traceparent"));
    const input = egressIssueSchema.parse(await c.req.json());
    return c.json(await platform.issueEgress(c.get("owner"), { ...input, traceId }), 201);
  });
  app.get("/api/platform/status", async (c) => c.json(await platform.platformStatus()));
  app.get("/api/platform/agents", (c) =>
    c.json({
      provider: config.machineProvider ?? "fake",
      agentIds: config.machineAgentIds ?? ["default"],
    }),
  );
  app.post("/api/platform/machines/:agentId/:action", async (c) => {
    const traceId = traceIdFrom(c.req.header("traceparent"));
    const body = z
      .record(z.string(), z.unknown())
      .parse((await c.req.json().catch(() => ({}))) ?? {});
    return c.json(
      await platform.platformAction(
        c.get("owner"),
        c.req.param("agentId"),
        c.req.param("action"),
        body,
        traceId,
      ),
    );
  });
  app.get("/api/mail/threads/:id", async (c) =>
    c.json(await workspace.thread(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/actions", async (c) => {
    const raw = await c.req.json();
    const input = proposalSchema.parse(raw);
    const goal = z
      .object({ key: z.string().min(1).max(80), revision: z.int().positive() })
      .optional()
      .parse(raw.fulfillment);
    if (input.kind === "email.send")
      for (const id of input.data.attachmentIds) await files.get(c.get("owner"), id);
    return c.json(
      await actions.propose(
        c.get("owner"),
        input,
        undefined,
        undefined,
        undefined,
        "default",
        undefined,
        goal,
      ),
      201,
    );
  });
  app.post("/api/actions/:id/decide", async (c) => {
    const body = z
      .object({ hash: z.string(), decision: z.enum(["approve", "deny"]) })
      .parse(await c.req.json());
    return c.json(
      await actions.decide(c.get("owner"), c.req.param("id"), body.hash, body.decision),
    );
  });
  app.get("/api/drafts", async (c) => c.json(await db.list(c.get("owner"), "drafts")));
  app.post("/api/drafts", async (c) => {
    const body = emailDraftSchema
      .extend({ id: z.string().uuid().optional() })
      .parse(await c.req.json());
    const existing = body.id
      ? await db.get<{ createdAt: string }>(c.get("owner"), "drafts", body.id)
      : null;
    if (body.id && !existing) throw new AppError("Draft not found", 404);
    return c.json(
      await db.put(c.get("owner"), "drafts", {
        ...body,
        id: body.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }),
      201,
    );
  });
  app.get("/api/main-thread", async (c) => {
    const main = await threads.ensureMain(c.get("owner"), traceIdFrom(c.req.header("traceparent")));
    return c.json({ threadId: main.id, existing: true, thread: main });
  });
  app.get("/api/conversation", async (c) => {
    const main = await threads.ensureMain(c.get("owner"), traceIdFrom(c.req.header("traceparent")));
    const snapshot = await threads.snapshot(c.get("owner"), main.id);
    return c.json({ messages: snapshot.messages, revision: snapshot.thread.revision });
  });
  app.put("/api/conversation", async (c) => {
    const body = await c.req.json();
    const messages = z.array(z.unknown()).max(1000).parse(body.messages);
    for (const message of messages) MessageSchema.parse(message);
    const traceId = traceIdFrom(c.req.header("traceparent"));
    const main = await threads.ensureMain(c.get("owner"), traceId);
    const expectedRevision =
      body.expectedRevision === undefined
        ? (await threads.snapshot(c.get("owner"), main.id)).thread.revision
        : z.number().int().nonnegative().parse(body.expectedRevision);
    try {
      const thread = await threads.saveMessages(
        c.get("owner"),
        main.id,
        { messages, expectedRevision },
        traceId,
      );
      return c.json({ ok: true, revision: thread.revision });
    } catch (error) {
      if (error instanceof ThreadRevisionConflict)
        return c.json({ error: error.message, revision: error.currentRevision }, 409);
      throw error;
    }
  });
  app.post("/api/files", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("Choose a PDF file");
    return c.json(
      await files.import(
        c.get("owner"),
        file.name,
        new Uint8Array(await file.arrayBuffer()),
        "由你上传",
      ),
      201,
    );
  });
  app.get("/api/files/:id/content", async (c) => {
    const file = await files.get(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", "application/pdf");
    c.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    return c.body(await files.bytes(c.get("owner"), file.id));
  });
  app.post("/api/files/:id/fill", async (c) => {
    const body = z
      .object({ fields: z.record(z.string(), z.union([z.string(), z.boolean()])) })
      .parse(await c.req.json());
    return c.json(await files.fill(c.get("owner"), c.req.param("id"), body.fields), 201);
  });
  app.post("/api/mail/import-attachment", async (c) => {
    const body = z.object({ reference: z.string() }).parse(await c.req.json());
    return c.json(await workspace.importAttachment(c.get("owner"), body.reference), 201);
  });
  app.post("/api/google/connect", async (c) => {
    const body = z
      .object({ capability: z.enum(["read", "write", "calendar"]) })
      .parse(await c.req.json());
    if (config.mode === "sample") {
      await db.put(c.get("owner"), "settings", {
        id: "google",
        enabled: true,
        connectionId: randomUUID(),
      });
      return c.json({ url: null, connected: true });
    }
    return c.json(
      await google.connect(
        c.get("owner"),
        body.capability === "write",
        body.capability === "calendar",
      ),
    );
  });
  app.post("/api/google/disconnect", async (c) => {
    if (config.mode === "sample")
      await db.put(c.get("owner"), "settings", { id: "google", enabled: false });
    else await google.disconnect(c.get("owner"));
    return c.json({ ok: true });
  });
  app.post("/api/browsers", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.create(c.get("owner"), body.url), 201);
  });
  app.get("/api/browsers/:id", async (c) => {
    const owner = c.get("owner");
    return c.json(browser.decorate(owner, await browser.get(owner, c.req.param("id"))));
  });
  app.post("/api/browsers/:id/navigate", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.navigate(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/close", async (c) =>
    c.json(await browser.close(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/read", async (c) =>
    c.json(await browser.read(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/browsers/:id/reopen", async (c) => {
    const raw = await c.req.text();
    const body = z.object({ url: z.url().max(4096).optional() }).parse(raw ? JSON.parse(raw) : {});
    return c.json(await browser.reopen(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/import-downloads", async (c) =>
    c.json(await browser.imports(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/preview", async (c) => {
    const response = await browser.preview(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", "image/png");
    return c.body(await response.arrayBuffer());
  });
  app.get("/api/browsers/:id/console", async (c) => {
    await browser.get(c.get("owner"), c.req.param("id"));
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    );
    return c.html(browser.console(c.get("owner"), c.req.param("id")));
  });
  app.post("/api/browsers/:id/console", async (c) => {
    await browser.input(c.get("owner"), c.req.param("id"), await c.req.json());
    return c.json({ ok: true });
  });
  app.all("/api/copilotkit/*", async (c) => {
    if (!agentConfigured(config))
      throw new AppError(
        "Configure a model and provider API key, or a valid AG-UI endpoint, to start chat",
        503,
      );
    const response = await runtime.fetch(c.req.raw);
    // Runtime 1.70 emits SSE strings; a WHATWG Response body requires byte chunks.
    const encoder = new TextEncoder();
    const body = response.body?.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, headers: response.headers });
  });
  app.get("/", (c) =>
    c.json({ name: "MyMuse", app: "http://localhost:8081", health: "/api/health" }),
  );
  return { app, auth, files, actions, workspace, agent, computer, threads, platform };
}

function traceIdFrom(traceparent?: string) {
  return traceparent?.split("-")[1] || randomUUID();
}
