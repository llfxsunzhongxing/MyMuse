import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { followGoals } from "../apps/server/src/followup.ts";
import { remember, snapshot } from "../apps/server/src/personal.ts";
import type {
  AgentMemory,
  AgentNotification,
  AgentTask,
  AgentWorkspace,
  Goal,
  Idea,
  Monitor,
  RunEvent,
} from "../packages/domain/src/agent.ts";

let db: Store, server: Awaited<ReturnType<typeof createApp>>, directory: string, token: string;
let config: Config;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const request = (path: string, body?: unknown) =>
  server.app.request(`/api/agent${path}`, {
    headers: headers(),
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
async function read<T>(path: string, body?: unknown, status = 200): Promise<T> {
  const response = await request(path, body);
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "mymuse-agent-api-"));
  db = await createStore({ dataDir: join(directory, "db") });
  config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(session.status, 200);
  token = (await session.json()).token;
});
beforeEach(async () => {
  // Keep persisted fixtures and the session, but give each independent test its
  // own app middleware state, including the per-connection request budget.
  await server.agent.stop();
  server = await createApp(db, config);
});
after(async () => {
  await server?.agent?.stop();
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("agent API requires a session and reports the actual worker state", async () => {
  assert.equal((await server.app.request("/api/agent")).status, 401);
  assert.equal(
    (
      await server.app.request("/api/agent/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Plan the week" }),
      })
    ).status,
    401,
  );
  const workspace = await read<AgentWorkspace>("");
  assert.equal(workspace.worker.running, false);
  assert.equal(workspace.identity.name, "MyMuse");
  assert.equal(workspace.identity.tone, "warm");
});

test("the local main conversation survives reopening and concurrent initialization", async () => {
  assert.equal((await server.app.request("/api/main-thread")).status, 401);
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => server.app.request("/api/main-thread", { headers: headers() })),
  );
  const threads = await Promise.all(responses.map((response) => response.json()));
  assert.ok(threads.every((thread) => thread.threadId === threads[0].threadId));
  assert.equal(threads[0].existing, true);
  const reopened = await (
    await server.app.request("/api/main-thread", { headers: headers() })
  ).json();
  assert.equal(reopened.threadId, threads[0].threadId);
  assert.equal(reopened.existing, true);
  assert.equal(await db.get("other-user", "conversation-settings", "main"), null);
});

test("task detail and controls stay scoped to the authenticated owner", async () => {
  const task = await read<AgentTask>(
    "/tasks",
    { prompt: "Plan the week", owner: "other-user" },
    201,
  );
  assert.equal(task.status, "queued");
  assert.ok(task.plan.length > 0);
  const hidden = await server.agent.createTask("other-user", { prompt: "Private task" });
  assert.equal((await request(`/tasks/${hidden.id}`)).status, 404);
  assert.equal((await request(`/tasks/${hidden.id}/control`, { action: "cancel" })).status, 404);
  assert.equal((await request(`/tasks/${hidden.id}/input`, { answer: "Private" })).status, 404);
  const snapshot = await read<AgentWorkspace>("");
  assert.ok(snapshot.tasks.some((item) => item.id === task.id));
  assert.ok(!snapshot.tasks.some((item) => item.id === hidden.id));
  assert.equal((await server.agent.getTask("other-user", hidden.id)).status, "queued");
  await server.agent.control("other-user", hidden.id, "cancel");
  assert.equal(
    (await read<AgentTask>(`/tasks/${task.id}/control`, { action: "pause" })).status,
    "paused",
  );
  assert.equal(
    (await read<AgentTask>(`/tasks/${task.id}/control`, { action: "resume" })).status,
    "queued",
  );
  assert.equal(
    (await read<AgentTask>(`/tasks/${task.id}/control`, { action: "cancel" })).status,
    "cancelled",
  );
  const detail = await read<{ task: AgentTask; events: RunEvent[]; artifacts: unknown[] }>(
    `/tasks/${task.id}`,
  );
  assert.equal(detail.task.status, "cancelled");
  assert.equal(detail.events.length, 3);
  assert.deepEqual(detail.artifacts, []);
});

test("agent request validation rejects malformed input with useful JSON errors", async () => {
  for (const [path, body] of [
    ["/tasks", { prompt: " " }],
    ["/tasks", { prompt: "Plan", kind: "unknown" }],
    ["/tasks/missing/control", { action: "delete" }],
    ["/tasks/missing/input", { answer: " " }],
    ["/goals", { title: " " }],
    ["/goals/missing", { status: "unknown" }],
    ["/goals/missing", { milestones: [{ id: "one", title: "Step", done: "yes" }] }],
    [
      "/monitors",
      { title: "Price", url: "https://example.com", condition: "price_below", value: "bad" },
    ],
    ["/monitors/missing/control", { action: "delete" }],
    ["/ideas/missing", { action: "accept", prompt: " " }],
    ["/memories", { text: " " }],
    ["/identity", { name: "MyMuse", tone: "angry" }],
    ["/sample-page", { text: "a".repeat(100001) }],
  ] satisfies [string, unknown][]) {
    const response = await request(path, body);
    assert.equal(response.status, 422, path);
    assert.equal(typeof (await response.json()).error, "string", path);
  }
  const malformed = await server.app.request("/api/agent/tasks", {
    method: "POST",
    headers: headers(),
    body: "{",
  });
  assert.equal(malformed.status, 400);
});

test("goal updates validate milestones and pausing a goal pauses its task", async () => {
  const goal = await read<Goal>("/goals", { title: "Travel", milestones: ["Choose dates"] }, 201);
  const task = await read<AgentTask>("/tasks", { prompt: "Find dates", goalId: goal.id }, 201);
  const saved = await read<Goal>(`/goals/${goal.id}`, {
    status: "paused",
    milestones: goal.milestones.map((milestone) => ({ ...milestone, done: true })),
  });
  assert.equal(saved.status, "paused");
  assert.equal(saved.milestones[0].done, true);
  assert.equal((await read<{ task: AgentTask }>(`/tasks/${task.id}`)).task.status, "paused");
  const hidden = await server.agent.createGoal("other-user", { title: "Private goal" });
  assert.equal((await request(`/goals/${hidden.id}`, { status: "completed" })).status, 404);
  assert.equal(
    (await request("/tasks", { prompt: "Link private goal", goalId: hidden.id })).status,
    404,
  );
});

test("memories can be edited and forgotten while identity changes persist", async () => {
  const main = await server.app.request("/api/main-thread", { headers: headers() });
  const mainId = (await main.json()).threadId as string;
  const memory = await read<AgentMemory>(
    "/memories",
    { text: "I prefer morning meetings", source: "You" },
    201,
  );
  const updated = await read<AgentMemory>(`/memories/${memory.id}`, {
    text: "I prefer afternoon meetings",
  });
  assert.equal(updated.id, memory.id);
  assert.equal(updated.createdAt, memory.createdAt);
  assert.equal(updated.source, "You");
  await db.put("other-user", "memories", { ...memory, id: "private-memory" });
  const privateIdentity = await db.get("other-user", "agent-settings", "identity");
  assert.equal((await request("/memories/private-memory", { text: "Overwrite" })).status, 404);
  assert.equal((await request("/memories/private-memory/forget", {})).status, 404);
  await read("/identity", {
    name: "Nova",
    tone: "concise",
    avatar: "lilac",
    showChatUpdates: false,
  });
  const snapshot = await read<AgentWorkspace>("");
  assert.equal(snapshot.identity.name, "Nova");
  assert.equal(snapshot.identity.tone, "concise");
  assert.equal(snapshot.identity.avatar, "lilac");
  assert.equal(snapshot.identity.showChatUpdates, false);
  assert.equal(
    (await request("/identity", { name: "Nova", tone: "warm", avatar: "invalid" })).status,
    422,
  );
  const memoriesResponse = await server.app.request(
    `/api/memory?agentId=default&scope=thread&threadId=${mainId}`,
    { headers: headers() },
  );
  const threadMemories = (await memoriesResponse.json()).memories as AgentMemory[];
  assert.equal(threadMemories.find((item) => item.id === memory.id)?.text, updated.text);
  assert.equal(snapshot.memories.length, 0);
  assert.deepEqual(await db.get("other-user", "agent-settings", "identity"), privateIdentity);
  assert.deepEqual(await read(`/memories/${memory.id}/forget`, {}), { ok: true });
  const after = await server.app.request(
    `/api/memory?agentId=default&scope=thread&threadId=${mainId}`,
    { headers: headers() },
  );
  assert.ok(
    !((await after.json()).memories as AgentMemory[]).some((item) => item.id === memory.id),
  );
  assert.ok(await db.get("other-user", "memories", "private-memory"));
});

test("idea dismissal survives refresh and concurrent acceptance creates one goal and task", async () => {
  const ideas = await read<Idea[]>("/ideas/refresh", {});
  assert.ok(ideas.length >= 2);
  assert.ok(ideas.every((idea) => idea.evidence.length > 0));
  const dismissed = ideas[0],
    accepted = ideas[1];
  assert.equal(
    (await read<Idea>(`/ideas/${dismissed.id}`, { action: "dismiss" })).status,
    "dismissed",
  );
  assert.equal(
    (await read<Idea[]>("/ideas/refresh", {})).find((idea) => idea.id === dismissed.id)?.status,
    "dismissed",
  );
  const before = await read<AgentWorkspace>("");
  const results = await Promise.all([
    read<Idea>(`/ideas/${accepted.id}`, { action: "accept" }),
    read<Idea>(`/ideas/${accepted.id}`, { action: "accept" }),
  ]);
  assert.equal(results[0].status, "accepted");
  assert.equal(results[0].taskId, results[1].taskId);
  const after = await read<AgentWorkspace>("");
  assert.equal(after.goals.length, before.goals.length + 1);
  assert.equal(after.tasks.length, before.tasks.length + 1);
  assert.ok(results[0].taskId);
  await read(`/tasks/${results[0].taskId}/control`, { action: "cancel" });
});

test("notification reads do not load the full agent workspace", async (t) => {
  t.mock.method(server.agent, "snapshot", async () => {
    throw new Error("notifications route must not call snapshot");
  });
  const response = await request("/notifications");
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(Array.isArray(await response.json()));
});

test("sample monitor saves its baseline and deduplicates notifications for repeated changes", async () => {
  await read("/sample-page", { text: "No tables available" });
  const monitor = await read<Monitor>(
    "/monitors",
    {
      title: "Dinner availability",
      url: "sample://availability",
      condition: "change",
      intervalMinutes: 1,
    },
    201,
  );
  const notifications = async () =>
    (await read<AgentNotification[]>("/notifications")).filter(
      (item) => item.taskId === monitor.taskId,
    );
  await server.agent.worker.tick();
  assert.equal(
    (await read<{ task: AgentTask }>(`/tasks/${monitor.taskId}`)).task.status,
    "scheduled",
  );
  assert.equal((await notifications()).length, 0);
  for (const text of [
    "One table at 7 pm",
    "One table at 7 pm",
    "Two tables at 7 pm",
    "One table at 7 pm",
  ]) {
    await read("/sample-page", { text });
    await read(`/monitors/${monitor.id}/control`, { action: "check" });
    await server.agent.worker.tick();
  }
  const found = await notifications();
  // Identical repeats stay quiet; the final flip back to a previously seen
  // page is a new change event and alerts again.
  assert.equal(found.length, 3);
  assert.ok(found.every((item) => !item.read));
  const readNotification = await read<AgentNotification>(`/notifications/${found[0].id}/read`, {});
  assert.equal(readNotification.read, true);
  assert.equal((await notifications()).find((item) => item.id === found[0].id)?.read, true);
  const snapshot = await read<AgentWorkspace>("");
  assert.equal(snapshot.monitors.find((item) => item.id === monitor.id)?.checks, 5);
  assert.equal(
    (await read<Monitor>(`/monitors/${monitor.id}/control`, { action: "pause" })).status,
    "paused",
  );
  assert.equal(
    (await read<Monitor>(`/monitors/${monitor.id}/control`, { action: "stop" })).status,
    "stopped",
  );
  await server.agent.notify(
    "other-user",
    "Private",
    "Private details",
    undefined,
    "private-notice",
  );
  const privateNotification = (await db.list<AgentNotification>("other-user", "notifications"))[0];
  assert.equal((await request(`/notifications/${privateNotification.id}/read`, {})).status, 404);
  assert.equal(
    (await db.get<AgentNotification>("other-user", "notifications", privateNotification.id))?.read,
    false,
  );
});

test("live mode rejects sample sources and hides the fixture mutation endpoint", async () => {
  const live = await createApp(db, {
    ...config,
    mode: "live",
    accessKey: "a-private-test-key-with-enough-characters",
  });
  try {
    const response = await live.app.request("/api/agent/sample-page", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "Changed" }),
    });
    assert.equal(response.status, 404);
    const monitor = await live.app.request("/api/agent/monitors", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ title: "Forbidden fixture", url: "sample://availability" }),
    });
    assert.equal(monitor.status, 422);
    assert.deepEqual(await db.get("local-user", "sample-pages", "availability"), {
      id: "availability",
      text: "One table at 7 pm",
    });
  } finally {
    await live.agent.stop();
  }
});

test("milestone delegation validates membership and deduplicates only the same request", async () => {
  const goal = await read<Goal>(
    "/goals",
    { title: "Budget", milestones: ["Review spending", "Save"] },
    201,
  );
  const other = await read<Goal>(
    "/goals",
    { title: "Other", milestones: ["Review spending"] },
    201,
  );
  const privateGoal = await server.agent.createGoal("other-user", {
    title: "Private",
    milestones: ["Review spending"],
  });
  const input = {
    prompt: "Review spending",
    goalId: goal.id,
    milestoneId: goal.milestones[0].id,
    requestId: "budget-request",
  };
  for (const [bad, status] of [
    [{ ...input, goalId: undefined }, 422],
    [{ ...input, goalId: privateGoal.id, milestoneId: privateGoal.milestones[0].id }, 404],
    [{ ...input, milestoneId: other.milestones[0].id }, 404],
    [{ ...input, milestoneId: "missing" }, 404],
  ] as const)
    assert.equal((await request("/tasks", bad)).status, status);
  const [first, replay] = await Promise.all([
    read<AgentTask>("/tasks", input, 201),
    read<AgentTask>("/tasks", input, 201),
  ]);
  assert.equal(first.id, replay.id);
  assert.equal(first.milestoneId, input.milestoneId);
  const later = await read<AgentTask>("/tasks", { ...input, requestId: "budget-later" }, 201);
  assert.notEqual(first.id, later.id);
  await read(`/goals/${goal.id}`, { status: "paused" });
  assert.equal((await read<{ task: AgentTask }>(`/tasks/${first.id}`)).task.status, "paused");
  const paused = await read<AgentTask>("/tasks", { ...input, requestId: "budget-paused" }, 201);
  assert.equal(paused.status, "paused");
  // A replay still recovers the original task after the milestone has been removed.
  await read(`/goals/${goal.id}`, { milestones: [] });
  assert.equal((await read<AgentTask>("/tasks", input, 201)).id, first.id);
  assert.equal((await request("/tasks", { ...input, requestId: "budget-deleted" })).status, 404);
  assert.equal(
    (await read<{ task: AgentTask }>(`/tasks/${first.id}`)).task.milestoneId,
    input.milestoneId,
  );
});

test("manual milestone completion preserves current titles, ordering and concurrent progress", async () => {
  const goal = await read<Goal>(
    "/goals",
    { title: "Travel", milestones: ["Dates", "Tickets"] },
    201,
  );
  const [dates, tickets] = goal.milestones;
  const renamed = { ...dates, title: "Confirm dates" };
  await read(`/goals/${goal.id}`, {
    milestones: [tickets, renamed, { id: "new", title: "Pack", done: true }],
  });
  await Promise.all([
    read(`/goals/${goal.id}/milestones/${dates.id}`, { done: true }),
    read(`/goals/${goal.id}/milestones/${tickets.id}`, { done: true }),
    read(`/goals/${goal.id}`, { status: "paused" }),
  ]);
  const saved = (await read<AgentWorkspace>("")).goals.find((item) => item.id === goal.id);
  assert.deepEqual(saved?.milestones, [
    { ...tickets, done: true },
    { ...renamed, done: true },
    { id: "new", title: "Pack", done: true },
  ]);
  assert.equal(saved?.status, "paused");
  await read(`/goals/${goal.id}/milestones/${dates.id}`, { done: false });
  assert.equal(
    (await request(`/goals/${goal.id}/milestones/${dates.id}`, { done: "yes" })).status,
    422,
  );
  await read(`/goals/${goal.id}`, { milestones: [tickets] });
  assert.equal(
    (await request(`/goals/${goal.id}/milestones/${dates.id}`, { done: true })).status,
    404,
  );
  const hidden = await server.agent.createGoal("other-user", {
    title: "Private",
    milestones: ["Private step"],
  });
  assert.equal(
    (await request(`/goals/${hidden.id}/milestones/${hidden.milestones[0].id}`, { done: true }))
      .status,
    404,
  );
});

test("a change watch alert lists the new and updated lines of the page", async () => {
  await read("/sample-page", {
    text: "AI jobs in Munich\nSiemens · Werkstudent AI · 2 openings\nBCG · Intern",
  });
  const monitor = await read<Monitor>(
    "/monitors",
    {
      title: "Munich AI jobs",
      url: "sample://availability",
      condition: "change",
      intervalMinutes: 1,
    },
    201,
  );
  await server.agent.worker.tick();
  await read("/sample-page", {
    text: "AI jobs in Munich\nSAP · Working Student AI Engineer\nSiemens · Werkstudent AI · 3 openings\nBCG · Intern",
  });
  await read(`/monitors/${monitor.id}/control`, { action: "check" });
  await server.agent.worker.tick();
  const [alert] = (await read<AgentNotification[]>("/notifications")).filter(
    (item) => item.taskId === monitor.taskId,
  );
  assert.equal(
    alert?.body,
    "Changed at sample://availability\nNew:\n• SAP · Working Student AI Engineer\nUpdated:\n• Siemens · Werkstudent AI · 3 openings",
  );
  const { task } = await read<{ task: AgentTask }>(`/tasks/${monitor.taskId}`);
  assert.equal(
    task.result,
    "Change found: 2 lines changed (1 new, 1 updated). A notification is ready.",
  );
  await read(`/monitors/${monitor.id}/control`, { action: "stop" });
});

test("a change watch stays quiet when only relative times change", async () => {
  await read("/sample-page", { text: "Jobs\nSiemens · Werkstudent AI · 3 minutes ago" });
  const monitor = await read<Monitor>(
    "/monitors",
    { title: "Quiet jobs", url: "sample://availability", condition: "change", intervalMinutes: 1 },
    201,
  );
  const alerts = async () =>
    (await read<AgentNotification[]>("/notifications")).filter(
      (item) => item.taskId === monitor.taskId,
    );
  await server.agent.worker.tick();
  for (const text of [
    "Jobs\nSiemens · Werkstudent AI · 58 minutes ago",
    "Jobs\nSiemens · Werkstudent AI · 1 hour ago",
  ]) {
    await read("/sample-page", { text });
    await read(`/monitors/${monitor.id}/control`, { action: "check" });
    await server.agent.worker.tick();
  }
  assert.equal((await alerts()).length, 0, "ticking timestamps are not news");
  await read("/sample-page", {
    text: "Jobs\nSAP · Working Student AI\nSiemens · Werkstudent AI · 2 hours ago",
  });
  await read(`/monitors/${monitor.id}/control`, { action: "check" });
  await server.agent.worker.tick();
  const [alert] = await alerts();
  assert.match(alert?.body ?? "", /New:\n• SAP · Working Student AI/);
  await read(`/monitors/${monitor.id}/control`, { action: "stop" });
});

test("a change watch alerts when only a price changes", async () => {
  await read("/sample-page", { text: "Headphones\nPrice: $399.99\nOnly 3 left" });
  const monitor = await read<Monitor>(
    "/monitors",
    { title: "Headphones", url: "sample://availability", condition: "change", intervalMinutes: 1 },
    201,
  );
  await server.agent.worker.tick();
  await read("/sample-page", { text: "Headphones\nPrice: $279.99\nOnly 3 left" });
  await read(`/monitors/${monitor.id}/control`, { action: "check" });
  await server.agent.worker.tick();
  const alerts = (await read<AgentNotification[]>("/notifications")).filter(
    (item) => item.taskId === monitor.taskId,
  );
  assert.equal(alerts.length, 1, "a price change is news");
  assert.equal(alerts[0]?.body, "Changed at sample://availability\nUpdated:\n• Price: $279.99");
  await read(`/monitors/${monitor.id}/control`, { action: "stop" });
});

test("a change watch alerts when a numbered listing is removed", async () => {
  await read("/sample-page", { text: "Rentals\nListing 101 · 2 bed\nListing 102 · 2 bed" });
  const monitor = await read<Monitor>(
    "/monitors",
    { title: "Rentals", url: "sample://availability", condition: "change", intervalMinutes: 1 },
    201,
  );
  await server.agent.worker.tick();
  await read("/sample-page", { text: "Rentals\nListing 102 · 2 bed" });
  await read(`/monitors/${monitor.id}/control`, { action: "check" });
  await server.agent.worker.tick();
  const alerts = (await read<AgentNotification[]>("/notifications")).filter(
    (item) => item.taskId === monitor.taskId,
  );
  assert.equal(alerts.length, 1, "a removed listing is news");
  assert.equal(
    alerts[0]?.body,
    "Changed at sample://availability\nRemoved:\n• Listing 101 · 2 bed",
  );
  await read(`/monitors/${monitor.id}/control`, { action: "stop" });
});

test("a change watch alerts on a change past the saved lines", async () => {
  const long = "x".repeat(300);
  const many = Array.from({ length: 2000 }, (_, i) => `Row ${i}`).join("\n");
  for (const [before, after] of [
    [`Terms\n${long} version 1`, `Terms\n${long} version 2`],
    [`${many}\nLast row: open`, `${many}\nLast row: closed`],
  ]) {
    await read("/sample-page", { text: before });
    const monitor = await read<Monitor>(
      "/monitors",
      { title: "Long page", url: "sample://availability", condition: "change", intervalMinutes: 1 },
      201,
    );
    await server.agent.worker.tick();
    await read("/sample-page", { text: after });
    await read(`/monitors/${monitor.id}/control`, { action: "check" });
    await server.agent.worker.tick();
    const alerts = (await read<AgentNotification[]>("/notifications")).filter(
      (item) => item.taskId === monitor.taskId,
    );
    assert.equal(alerts.length, 1, "a change past the saved lines is still news");
    assert.match(alerts[0]?.body ?? "", /^Condition met at sample:\/\/availability: /);
    await read(`/monitors/${monitor.id}/control`, { action: "stop" });
  }
});

test("agent workspace and notification endpoints drop a completed personal reminder together", async () => {
  const owner = "local-user";
  const date = "2025-09-20T04:00:00.000Z";
  const goal = { layer: "goal", key: "提醒一致性", value: "核对合同", from: date, due: date };
  const expected = (await snapshot(db, owner)).revision;
  await remember(db, owner, { ...goal, expected });
  await followGoals(db, Date.parse(date));
  const current = async () =>
    (await read<AgentNotification[]>("/notifications")).filter((n) => n.topic === goal.key);
  const [notice] = await current();
  assert.ok(notice);
  assert.ok((await read<AgentWorkspace>("")).notifications.some((n) => n.id === notice.id));
  await read("/notifications/" + notice.id + "/feedback", { feedback: "delivered" });
  await remember(db, owner, { ...goal, expected: expected + 1, status: "done" });
  assert.deepEqual(await current(), []);
  assert.ok(!(await read<AgentWorkspace>("")).notifications.some((n) => n.id === notice.id));
  await read("/notifications/" + notice.id + "/read", {}, 409);
  await read("/notifications/" + notice.id + "/feedback", { feedback: "mute" }, 409);
});

test("goal schedule is explicit, refreshable and protected against stale edits", async () => {
  const targetDate = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
  const g = await read<Goal>(
    "/goals",
    { title: "学习计划", targetDate, milestones: ["阅读", "复盘"] },
    201,
  );
  assert.equal(g.review?.phase, "on_track");
  const path = "/goals/" + g.id;
  const patch = { targetDate, version: g.review?.version };
  await read(path + "/milestones/" + g.milestones[0].id, { done: true });
  assert.equal((await request(path + "/schedule", patch)).status, 409);
  const latest = await read<NonNullable<Goal["review"]>>(path + "/review");
  assert.equal(latest.nextId, g.milestones[1].id);
  const saved = await read<Goal>(path + "/schedule", { targetDate, version: latest.version });
  assert.equal(saved.review?.remaining.length, 1);
  assert.equal(
    (await read<AgentWorkspace>("")).goals.find((item) => item.id === g.id)?.review?.version,
    saved.review?.version,
  );
  await read(path, { status: "paused" });
  assert.equal((await read<NonNullable<Goal["review"]>>(path + "/review")).phase, "paused");
});
test("reschedule preview never writes, guards calendar rollover and concurrent progress", async () => {
  const day = (n: number) =>
    new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10);
  const g = await read<Goal>(
    "/goals",
    { title: "调整排期", milestones: ["准备", "执行", "复核"], targetDate: day(1) },
    201,
  );
  const path = "/goals/" + g.id;
  await read(path + "/milestones/" + g.milestones[0].id, { done: true });
  const review = await read<NonNullable<Goal["review"]>>(path + "/review");
  const input = { version: review.version, targetDate: day(20) };
  const preview = await read<NonNullable<Goal["review"]>>(path + "/schedule/preview", input);
  assert.deepEqual(
    preview.remaining.map((m) => m.baseline),
    [day(10), day(20)],
  );
  assert.equal((await db.get<Goal>("local-user", "goals", g.id))?.schedule?.target, day(1));
  assert.equal(
    (await request(path + "/schedule/preview", { ...input, targetDate: day(-1) })).status,
    422,
  );
  const compressed = await read<NonNullable<Goal["review"]>>(path + "/schedule/preview", {
    ...input,
    targetDate: day(0),
  });
  assert.equal(compressed.compressed, true);
  assert.equal(
    (await request(path + "/schedule", { ...input, previewVersion: compressed.version })).status,
    409,
  );
  await read(path + "/milestones/" + g.milestones[1].id, { done: true });
  assert.equal(
    (await request(path + "/schedule", { ...input, previewVersion: preview.version })).status,
    409,
  );
  const updated = await read<NonNullable<Goal["review"]>>(path + "/review");
  const fresh = { ...input, version: updated.version };
  const next = await read<NonNullable<Goal["review"]>>(path + "/schedule/preview", fresh);
  const saved = await read<Goal>(path + "/schedule", { ...fresh, previewVersion: next.version });
  assert.deepEqual(saved.review, next);
  assert.deepEqual(
    saved.milestones.map((m) => m.done),
    [true, true, false],
  );
});
test("calendar previews recheck conflicts before save, preserve privacy and skip other plans", async () => {
  const day = (n: number) =>
    new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10);
  const g = await read<Goal>(
    "/goals",
    { title: "日历排期", milestones: ["准备", "执行"], targetDate: day(10) },
    201,
  );
  const path = "/goals/" + g.id + "/schedule";
  const input = { version: g.review?.version, targetDate: day(14), calendarMinutes: 60 };
  assert.equal((await request(path, input)).status, 409);
  const preview = await read<NonNullable<Goal["review"]>>(path + "/preview", input);
  assert.ok(preview.plan);
  const slot = preview.plan.slots[0];
  await db.put("local-user", "events", {
    id: "conflict",
    calendarId: "primary",
    title: "敏感会议标题",
    allDay: false,
    start: slot.start,
    end: slot.end,
  });
  assert.equal((await request(path, { ...input, previewVersion: preview.version })).status, 409);
  assert.equal((await db.get<Goal>("local-user", "goals", g.id))?.schedule?.target, day(10));
  const next = await read<NonNullable<Goal["review"]>>(path + "/preview", input);
  assert.ok(next.plan);
  assert.ok(next.plan.slots[0].start >= slot.end);
  assert.ok(!JSON.stringify(next).includes("敏感会议标题"));
  const saved = await read<Goal>(path, { ...input, previewVersion: next.version });
  assert.deepEqual(saved.schedule?.plan, next.plan);
  assert.equal(
    (await read<NonNullable<Goal["review"]>>("/goals/" + g.id + "/review")).version,
    next.version,
  );
  const other = await read<Goal>(
    "/goals",
    { title: "另一计划", milestones: ["执行"], targetDate: day(10) },
    201,
  );
  const later = await read<NonNullable<Goal["review"]>>(
    "/goals/" + other.id + "/schedule/preview",
    { ...input, version: other.review?.version },
  );
  assert.ok(later.plan);
  assert.ok(later.plan.slots[0].start >= next.plan.slots[1].end);
  assert.equal(
    (await request(path + "/preview", { ...input, version: next.version, targetDate: day(90) }))
      .status,
    422,
  );
  const page = server.agent.workspace.eventsPage.bind(server.agent.workspace);
  try {
    server.agent.workspace.eventsPage = async () => ({ events: [], truncated: true });
    assert.equal(
      (await request(path + "/preview", { ...input, version: next.version })).status,
      422,
    );
    server.agent.workspace.eventsPage = async () => null;
    assert.equal(
      (await request(path + "/preview", { ...input, version: next.version })).status,
      409,
    );
  } finally {
    server.agent.workspace.eventsPage = page;
  }
});
test("coordinated calendar plans respect importance, reject stale progress and recheck reservations", async () => {
  const day = (n: number) =>
    new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10);
  const agent = server.agent;
  const owner = "local-user";
  for (const g of await db.list<Goal>(owner, "goals"))
    if (g.schedule?.plan) await agent.updateGoal(owner, g.id, { status: "paused" });
  async function make(title: string, important: boolean) {
    const g = await agent.createGoal(owner, {
      title,
      targetDate: day(14),
      milestones: ["完成", "待办"],
    });
    g.important = important;
    g.milestones[0].done = true;
    assert.ok(g.schedule);
    g.schedule.plan = { minutes: 60, source: "示例", slots: [] };
    await db.put(owner, "goals", g);
    return g;
  }
  const a = await make("常规", false),
    b = await make("重点", true);
  const preview = () =>
    read<import("../packages/domain/src/agent.ts").GoalCoordination>("/planning/preview", {});
  const first = await preview();
  assert.deepEqual(
    first.entries.map((e) => e.id),
    [b.id, a.id],
  );
  const slot = first.entries[0].schedule.plan.slots[0];
  assert.ok(first.entries[1].schedule.plan.slots[0].start >= slot.end);
  const confirm = "/planning/confirm";
  await db.put(owner, "events", {
    id: "new-block",
    title: "private",
    calendarId: "primary",
    start: slot.start,
    end: slot.end,
    allDay: false,
  });
  assert.equal((await request(confirm, { version: first.version })).status, 409);
  const next = await preview();
  await agent.updateGoal(owner, a.id, { important: true });
  assert.equal((await request(confirm, { version: next.version })).status, 409);
  assert.equal((await db.get<Goal>(owner, "goals", b.id))?.schedule?.plan?.slots.length, 0);
  const concurrent = await preview();
  const original = agent.workspace.eventsPage.bind(agent.workspace);
  try {
    agent.workspace.eventsPage = async (...args) => {
      const page = await original(...args);
      await agent.setMilestoneDone(owner, a.id, a.milestones[1].id, true);
      return page;
    };
    assert.equal((await request(confirm, { version: concurrent.version })).status, 409);
    assert.equal((await db.get<Goal>(owner, "goals", b.id))?.schedule?.plan?.slots.length, 0);
    assert.equal((await db.get<Goal>(owner, "goals", a.id))?.milestones[1].done, true);
  } finally {
    agent.workspace.eventsPage = original;
  }
  await agent.setMilestoneDone(owner, a.id, a.milestones[1].id, false);
  const current = await preview();
  await read(confirm, { version: current.version });
  for (const entry of current.entries) {
    const saved = await db.get<Goal>(owner, "goals", entry.id);
    assert.deepEqual(saved?.schedule, entry.schedule);
    assert.equal(saved?.milestones[0].done, true);
    assert.equal(saved?.schedule?.target, day(14));
  }
});
test("coordination protects ongoing work and falls back to deadlines when only one early slot fits", async () => {
  const owner = "deadline-test";
  const day = (n: number) =>
    new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10);
  let n = 2;
  while ([0, 6].includes(new Date(day(n)).getUTCDay())) n++;
  const make = async (title: string, important: boolean, targetDate: string, ongoing = false) => {
    const g = await server.agent.createGoal(owner, { title, milestones: ["阶段"], targetDate });
    assert.ok(g.schedule);
    g.important = important;
    g.schedule.plan = {
      minutes: 60,
      source: "示例",
      slots: ongoing
        ? [
            {
              id: g.milestones[0].id,
              start: new Date(Date.now() - 60000).toISOString(),
              end: new Date(Date.now() + 3540000).toISOString(),
            },
          ]
        : [],
    };
    await db.put(owner, "goals", g);
    return g;
  };
  const frozen = await make("进行中", true, day(14), true);
  const urgent = await make("即将到期", false, day(n));
  const later = await make("重点", true, day(14));
  await db.put(owner, "events", {
    id: "limited",
    calendarId: "primary",
    start: day(0) + "T00:00:00+08:00",
    end: day(n) + "T17:00:00+08:00",
    allDay: false,
    timeZone: "Asia/Shanghai",
  });
  const { coordinate } = await import("../apps/server/src/engine/goal-coordination.ts");
  const result = await coordinate(server.agent, owner, {}, false);
  assert.equal(result.deadlineFirst, true);
  assert.deepEqual(
    result.entries.map((g) => g.id),
    [urgent.id, later.id],
  );
  assert.equal(result.fixed[0].id, frozen.id);
  await coordinate(server.agent, owner, { version: result.version }, true);
  assert.deepEqual((await db.get<Goal>(owner, "goals", frozen.id))?.schedule, frozen.schedule);
});
test("a confirmed change removes unlinked reminders and freezes only conflicting calendar plans", async () => {
  const owner = "memory-planning";
  const plus = (n: number) =>
    new Date(Date.now() + 8 * 3600000 + n * 86400000).toISOString().slice(0, 10);
  const g = await server.agent.createGoal(owner, {
    title: "骑车通勤",
    targetDate: plus(12),
    milestones: ["出发"],
  });
  const other = await server.agent.createGoal(owner, {
    title: "准备报告",
    targetDate: plus(12),
    milestones: ["校对"],
  });
  for (const goal of [g, other]) {
    assert.ok(goal.schedule);
    goal.schedule.plan = { source: "示例", minutes: 60, slots: [] };
    await db.put(owner, "goals", goal);
  }
  const { coordinate } = await import("../apps/server/src/engine/goal-coordination.ts");
  const { previewSchedule, reviewGoal } = await import("../apps/server/src/engine/goal-review.ts");
  const before = await coordinate(server.agent, owner, {}, false);
  await remember(db, owner, { expected: 0, key: "通勤", value: "骑自行车" });
  await remember(db, owner, {
    expected: 1,
    key: "周末",
    layer: "goal",
    value: "骑车出游",
    due: new Date().toISOString(),
  });
  await remember(db, owner, { expected: 2, key: "健康", value: "腿受伤了", suspends: ["通勤"] });
  await assert.rejects(
    coordinate(server.agent, owner, { version: before.version }, true),
    /已变化/,
  );
  const result = await coordinate(server.agent, owner, {}, false);
  assert.equal(result.fixed[0].id, g.id);
  assert.deepEqual(
    result.entries.map((e) => e.id),
    [other.id],
  );
  await assert.rejects(
    previewSchedule(
      db,
      owner,
      g.id,
      { version: reviewGoal(g).version, targetDate: plus(10), calendarMinutes: 60 },
      server.agent,
    ),
    /已暂停/,
  );
  await followGoals(db, Date.parse(plus(1) + "T11:00:00+08:00"));
  assert.equal(
    (await db.list<AgentNotification>(owner, "notifications")).some((n) => n.topic === "周末"),
    false,
  );
});
