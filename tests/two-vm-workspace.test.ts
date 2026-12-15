import assert from "node:assert/strict";
import test from "node:test";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import type { AgentTask } from "../packages/domain/src/agent.ts";
import { browserFixture } from "./helpers/browser.ts";
import { modelFixture } from "./helpers/model.ts";

test("cloud workspace routes validate deployment scope and keep guest traffic attached to its agent", async (t) => {
  const paths: string[] = [];
  const first = new Map<string, string>();
  const second = new Map<string, string>();
  const fixture = await browserFixture(t, (path, body) => {
    paths.push(path);
    const files = path.includes("/second/") ? second : first;
    if (path.endsWith("/file-write")) {
      files.set(String(body.path), String(body.text));
      return { data: { path: body.path, size: String(body.text).length } };
    }
    const name = String(body.path ?? body.url).replace("workspace:/", "");
    const value = files.get(name);
    if (value === undefined) return { status: 404, data: { error: "file not found" } };
    return path.endsWith("/browser-read")
      ? { data: { url: body.url, title: "Fixture HTML", text: value, truncated: false } }
      : { data: { path: body.path, text: value } };
  });
  const server = await createApp(fixture.db, {
    ...fixture.config,
    infraUrl: fixture.config.workerUrl,
    workerUrl: undefined,
    machineProvider: "cloud-hypervisor",
    machineAgentIds: ["default", "second"],
    taskWorkerEnabled: false,
  });
  t.after(() => server.agent.stop());
  const { token } = await server.auth.session();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const machines = await server.app.request("/api/platform/agents", { headers });
  assert.deepEqual(await machines.json(), {
    provider: "cloud-hypervisor",
    agentIds: ["default", "second"],
  });
  const run = (id: string, action: string, props: object) =>
    server.app.request(`/api/platform/machines/${id}/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify(props),
    });
  assert.equal((await run("unknown", "files-list", {})).status, 404);
  assert.equal((await run("default", "file-write", { path: "test.html" })).status, 422);
  assert.equal(
    (await run("default", "file-write", { path: "test.html", text: "first" })).status,
    200,
  );
  assert.equal((await run("second", "file-read", { path: "test.html" })).status, 404);
  assert.equal(
    (await run("second", "file-write", { path: "test.html", text: "second" })).status,
    200,
  );
  const page = await run("second", "browser-read", { url: "workspace:/test.html" });
  assert.deepEqual(await page.json(), {
    url: "workspace:/test.html",
    title: "Fixture HTML",
    text: "second",
    truncated: false,
  });
  assert.deepEqual(paths, [
    "/v1/machines/default/file-write",
    "/v1/machines/second/file-read",
    "/v1/machines/second/file-write",
    "/v1/machines/second/browser-read",
  ]);
});

test("a resumed task opens the destination VM after owner handoff", async (t) => {
  const paths: string[] = [];
  const fixture = await browserFixture(t, (path, body) => {
    paths.push(path);
    return { data: { url: body.url, title: "Destination", text: "From second", truncated: false } };
  });
  const model = await modelFixture(t, (index) => {
    if (index === 0)
      return { name: "read_guest_page", arguments: { url: "workspace:/handoff.html" } };
    if (index === 1)
      return { name: "finish_task", arguments: { summary: "Destination read complete" } };
    return undefined;
  });
  const server = await createApp(fixture.db, {
    ...fixture.config,
    model: "openai/fixture",
    agentBackend: "model",
    infraUrl: fixture.config.workerUrl,
    workerUrl: undefined,
    machineProvider: "cloud-hypervisor",
    machineAgentIds: ["default", "second"],
    taskWorkerEnabled: true,
  });
  t.after(() => server.agent.stop());
  const owner = "local-user";
  const task = await server.agent.createTask(
    owner,
    { prompt: "Read the file", kind: "agent" },
    undefined,
    true,
  );
  await server.agent.handoffTask(owner, task.id, {
    toAgentId: "second",
    expectedAgentId: "default",
    expectedAssignmentVersion: 0,
  });
  await server.agent.control(owner, task.id, "resume");
  await server.agent.worker.tick();
  const complete = await fixture.db.get<AgentTask>(owner, "tasks", task.id);
  assert.equal(complete?.status, "succeeded", complete?.error ?? "model fixture must finish");
  assert.equal(complete?.agentId, "second");
  assert.deepEqual(paths, ["/v1/machines/second/browser-read"]);
  assert.ok(model.requests[0]?.body.includes("handoff"));
  assert.ok(model.requests[1]?.body.includes("From second"));
  const audit = await server.platform.audit(owner);
  assert.ok(
    audit.some(
      (event) =>
        event.action === "machine.browser-read" &&
        event.origin === "agent" &&
        event.agent_id === "second",
    ),
  );
});

test("cloud conversations use the default guest through the same workspace API", async (t) => {
  const paths: string[] = [];
  const fixture = await browserFixture(t, (path, body) => {
    paths.push(path);
    return { data: { url: body.url, title: "Guest", text: "Observed in VM", truncated: false } };
  });
  const model = await modelFixture(t, (index) =>
    index === 0
      ? { name: "read_guest_page", arguments: { url: "workspace:/test.html" } }
      : undefined,
  );
  const config = {
    ...fixture.config,
    model: "openai/fixture",
    agentBackend: "model" as const,
    infraUrl: fixture.config.workerUrl,
    machineProvider: "cloud-hypervisor" as const,
    machineAgentIds: ["default", "second"],
    taskWorkerEnabled: false,
  };
  const server = await createApp(fixture.db, config);
  t.after(() => server.agent.stop());
  const conversation = new ConversationAgent(config, server.agent, "local-user");
  const input: RunAgentInput = {
    threadId: "cloud-chat-fixture",
    runId: "12345678-1234-4123-8123-123456789012",
    messages: [{ id: "source-message", role: "user", content: "Read my guest page" }],
    tools: [],
    context: [],
    state: {},
  };
  const events = await lastValueFrom(conversation.run(input).pipe(toArray()));
  const result = events.find((event) => event.type === EventType.TOOL_CALL_RESULT);
  assert.match(String(result?.content), /Observed in VM/);
  assert.deepEqual(paths, ["/v1/machines/default/browser-read"]);
  assert.ok(!model.requests[0]?.body.includes("run_computer_command"));
  assert.ok(
    (await server.platform.audit("local-user")).some(
      (row) =>
        row.action === "machine.browser-read" &&
        row.origin === "agent" &&
        row.agent_id === "default",
    ),
  );
});
