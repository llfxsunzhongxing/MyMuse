import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import type {
  ConversationThread,
  ConversationThreadPage,
  ThreadConversationSnapshot,
} from "../packages/domain/src/chat.ts";

let directory: string;
let db: Store;
let server: Awaited<ReturnType<typeof createApp>>;
let token: string;
const owner = "local-user";

const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
async function request(path: string, method = "GET", body?: unknown) {
  return server.app.request(`/api${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function json<T>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> {
  const response = await request(path, method, body);
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}
function userMessage(content: string) {
  return { id: randomUUID(), role: "user", content };
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "mymuse-chat-threads-"));
  db = await createStore({ dataDir: join(directory, "db") });
  await db.put(owner, "conversations", { id: "default", messages: [userMessage("legacy chat")] });
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
    machineProvider: "fake",
  };
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});

after(async () => {
  await server?.agent.stop();
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("main conversation is stable and legacy default conversation stays hidden", async () => {
  const [first, second] = await Promise.all([
    json<{ threadId: string; thread: ConversationThread }>("/main-thread"),
    json<{ threadId: string; thread: ConversationThread }>("/main-thread"),
  ]);
  assert.equal(first.threadId, second.threadId);
  assert.equal(first.thread.isMain, true);
  assert.equal(first.thread.name, "主对话");
  const conversation = await json<{ messages: unknown[]; revision: number }>("/conversation");
  assert.deepEqual(conversation.messages, []);
  assert.equal(conversation.revision, 0);
  assert.equal(await db.get(owner, "conversations", "default").then(Boolean), true);
});

test("legacy conversation routes map to the new main thread with revision checks", async () => {
  const message = userMessage("main compatibility");
  const saved = await json<{ ok: boolean; revision: number }>("/conversation", "PUT", {
    messages: [message],
    expectedRevision: 0,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const snapshot = await json<{ messages: unknown[]; revision: number }>("/conversation");
  assert.deepEqual(snapshot.messages, [message]);
  assert.equal(snapshot.revision, 1);
  const conflict = await request("/conversation", "PUT", {
    messages: [userMessage("stale main")],
    expectedRevision: 0,
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).revision, 1);
});

test("threads support create, rename, archive, restore, pagination and no deletion", async () => {
  const created: ConversationThread[] = [];
  for (let index = 0; index < 4; index++)
    created.push(
      await json<ConversationThread>("/chat/threads", "POST", { name: `会话 ${index}` }, 201),
    );
  const page = await json<ConversationThreadPage>("/chat/threads?limit=2&archived=false");
  assert.equal(page.threads.length, 2);
  assert.ok(page.nextCursor);
  const next = await json<ConversationThreadPage>(
    `/chat/threads?limit=2&archived=false&cursor=${encodeURIComponent(page.nextCursor as string)}`,
  );
  assert.equal(next.threads.length, 2);
  assert.equal(new Set([...page.threads, ...next.threads].map((thread) => thread.id)).size, 4);

  const target = created[0] as ConversationThread;
  const renamed = await json<ConversationThread>(`/chat/threads/${target.id}`, "PATCH", {
    name: "工作",
  });
  assert.equal(renamed.name, "工作");
  const archived = await json<ConversationThread>(`/chat/threads/${target.id}`, "PATCH", {
    archived: true,
  });
  assert.equal(archived.archived, true);
  const archivedPage = await json<ConversationThreadPage>("/chat/threads?archived=true");
  assert.ok(archivedPage.threads.some((thread) => thread.id === target.id));
  await json<ConversationThread>(`/chat/threads/${target.id}`, "PATCH", { archived: false });
  const main = await json<{ thread: ConversationThread }>("/main-thread");
  const forbidden = await request(`/chat/threads/${main.thread.id}`, "PATCH", {
    name: "Changed",
  });
  assert.equal(forbidden.status, 409);
  assert.equal((await request(`/chat/threads/${target.id}`, "DELETE")).status, 404);
});

test("messages remain isolated, auto-title once and reject stale revisions", async () => {
  const first = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const second = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const firstMessage = userMessage("这是第一个会话");
  const saved = await json<{ ok: true; thread: ConversationThread }>(
    `/chat/threads/${first.id}/messages`,
    "PUT",
    { messages: [firstMessage], expectedRevision: 0 },
  );
  assert.equal(saved.thread.revision, 1);
  assert.equal(saved.thread.name, "这是第一个会话");
  const firstSnapshot = await json<ThreadConversationSnapshot>(
    `/chat/threads/${first.id}/messages`,
  );
  assert.deepEqual(firstSnapshot.messages, [firstMessage]);
  const secondSnapshot = await json<ThreadConversationSnapshot>(
    `/chat/threads/${second.id}/messages`,
  );
  assert.deepEqual(secondSnapshot.messages, []);

  const conflict = await request(`/chat/threads/${first.id}/messages`, "PUT", {
    messages: [userMessage("stale")],
    expectedRevision: 0,
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).revision, 1);
  await json<ConversationThread>(`/chat/threads/${first.id}`, "PATCH", { archived: true });
  const archivedWrite = await request(`/chat/threads/${first.id}/messages`, "PUT", {
    messages: [userMessage("blocked")],
    expectedRevision: 1,
  });
  assert.equal(archivedWrite.status, 409);
  await assert.rejects(server.agent.contextForRun(owner, first.id), /归档会话/);
});

test("memory and handoff scopes isolate threads while shared background stays visible", async () => {
  const first = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const second = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  await json(
    "/memory",
    "POST",
    {
      agentId: "default",
      scope: "shared",
      layer: "background",
      text: "Always use Chinese",
      source: "Human",
      status: "observed",
    },
    201,
  );
  await json(
    "/memory",
    "POST",
    {
      agentId: "default",
      scope: "thread",
      threadId: first.id,
      layer: "task",
      text: "First-thread fact",
      source: "Human",
      status: "observed",
    },
    201,
  );
  const firstMemories = await json<{
    memories: Array<{ text: string; scope: string; threadId?: string }>;
  }>(`/memory?agentId=default&scope=all&threadId=${first.id}`);
  assert.equal(firstMemories.memories.length, 2);
  const secondThreadOnly = await json<{ memories: Array<{ text: string }> }>(
    `/memory?agentId=default&scope=thread&threadId=${second.id}`,
  );
  assert.deepEqual(secondThreadOnly.memories, []);
  await json(
    "/memory/handoff",
    "PATCH",
    {
      agentId: "default",
      threadId: first.id,
      lastProcessed: "Only first",
      filesChanged: ["thread.txt"],
    },
    200,
  );
  const firstHandoff = await json<{ handoff: { lastProcessed: string } }>(
    `/memory?agentId=default&scope=thread&threadId=${first.id}`,
  );
  assert.equal(firstHandoff.handoff.lastProcessed, "Only first");
  const secondHandoff = await json<{ handoff: { lastProcessed: string } }>(
    `/memory?agentId=default&scope=thread&threadId=${second.id}`,
  );
  assert.equal(secondHandoff.handoff.lastProcessed, "");
});

test("run context contains shared and current memory but excludes stale and other threads", async () => {
  const first = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const second = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  for (const memory of [
    {
      scope: "shared",
      layer: "background",
      text: "Shared preference",
      status: "observed",
    },
    {
      scope: "thread",
      threadId: first.id,
      layer: "task",
      text: "First task memory",
      status: "observed",
    },
    {
      scope: "thread",
      threadId: first.id,
      layer: "history",
      text: "Stale first history",
      status: "stale",
    },
    {
      scope: "thread",
      threadId: second.id,
      layer: "task",
      text: "Second task memory",
      status: "observed",
    },
  ])
    await json(
      "/memory",
      "POST",
      {
        agentId: "default",
        source: "Human",
        ...memory,
      },
      201,
    );
  const firstContext = await server.agent.contextForRun(owner, first.id);
  assert.equal(firstContext.threadId, first.id);
  const firstTexts = firstContext.context.memories.map((memory) => memory.text);
  assert.ok(firstTexts.includes("Shared preference"));
  assert.ok(firstTexts.includes("First task memory"));
  assert.ok(!firstTexts.includes("Stale first history"));
  assert.ok(!firstTexts.includes("Second task memory"));
  const secondContext = await server.agent.contextForRun(owner, second.id);
  const secondTexts = secondContext.context.memories.map((memory) => memory.text);
  assert.ok(secondTexts.includes("Shared preference"));
  assert.ok(secondTexts.includes("Second task memory"));
  assert.ok(!secondTexts.includes("First task memory"));
  assert.ok(!secondTexts.includes("Stale first history"));
});

test("historical bodies and search are scoped to the authorized conversation", async () => {
  const first = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const second = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const message = userMessage("Journal search-muse from this thread only");
  await json(`/chat/threads/${first.id}/messages`, "PUT", {
    messages: [message],
    expectedRevision: 0,
  });
  const memory = await json<{ id: string }>(
    "/memory",
    "POST",
    {
      agentId: "default",
      scope: "thread",
      threadId: first.id,
      layer: "history",
      text: "A long journal about SEARCH-MUSE",
      source: "Project journal",
      status: "inferred",
    },
    201,
  );
  const read = (threadId: string, kind: "memory" | "message", id: string) =>
    server.agent.readHistory(owner, threadId, { kind, id, offset: 0 });
  assert.equal((await read(first.id, "message", message.id)).text, message.content);
  assert.equal((await read(first.id, "memory", memory.id)).source, "Project journal");
  await assert.rejects(read(second.id, "message", message.id), /没有这条历史记录/);
  await assert.rejects(read(second.id, "memory", memory.id), /没有这条历史记录/);
  const found = await server.agent.findHistory(owner, first.id, "search-muse");
  assert.deepEqual(new Set(found.map((item) => item.id)), new Set([message.id, memory.id]));
  assert.deepEqual(await server.agent.findHistory(owner, second.id, "search-muse"), []);
  const elsewhere = await json<{ memories: Array<{ id: string }> }>(
    `/memory?scope=all&threadId=${second.id}`,
  );
  assert.ok(!elsewhere.memories.some((item) => item.id === memory.id));
  await json(`/chat/threads/${first.id}`, "PATCH", { archived: true });
  await assert.rejects(read(first.id, "memory", memory.id), /没有这条历史记录/);
});

test("concurrent handoff patches preserve fields written by separate devices", async () => {
  const thread = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const scope = { agentId: "default", threadId: thread.id };
  await Promise.all([
    json("/memory/handoff", "PATCH", { ...scope, filesChanged: ["workspace/notes.md"] }),
    json("/memory/handoff", "PATCH", { ...scope, unfinished: ["verify notes"] }),
  ]);
  const { handoff } = await json<{ handoff: { filesChanged: string[]; unfinished: string[] } }>(
    `/memory?scope=thread&threadId=${thread.id}`,
  );
  assert.deepEqual(handoff.filesChanged, ["workspace/notes.md"]);
  assert.deepEqual(handoff.unfinished, ["verify notes"]);
});

test("tasks record an internal origin thread and chat views stay scoped", async () => {
  const first = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const second = await json<ConversationThread>("/chat/threads", "POST", {}, 201);
  const linked = await server.agent.createTask(
    owner,
    { prompt: "Linked task" },
    undefined,
    false,
    first.id,
  );
  const legacy = await server.agent.createTask(owner, { prompt: "Legacy task" });
  const firstView = await server.agent.snapshotForThread(owner, first.id);
  const secondView = await server.agent.snapshotForThread(owner, second.id);
  assert.ok(firstView.tasks.some((task) => task.id === linked.id));
  assert.ok(!firstView.tasks.some((task) => task.id === legacy.id));
  assert.ok(!secondView.tasks.some((task) => task.id === linked.id));
  assert.equal((await server.agent.snapshot(owner)).tasks.length >= 2, true);
});
