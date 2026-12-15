import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  assembleRunContext,
  type ContextMemory,
  historyPage,
  recentConversation,
} from "../apps/server/src/engine/context.ts";

const handoff = {
  lastProcessed: "Use current state first",
  filesChanged: [],
  unfinished: [],
  openConclusions: [],
  updatedAt: "1970-01-01T00:00:00.000Z",
};
const memory = (
  id: string,
  scope: ContextMemory["scope"],
  layer: ContextMemory["layer"],
  text: string,
  status: ContextMemory["status"] = "observed",
): ContextMemory => ({
  id,
  scope,
  layer,
  text,
  status,
  source: "Human",
  updatedAt: handoff.updatedAt,
});

test("context carries shared and task facts but only indexes archived text", async () => {
  const privateTail = "detailed history beyond preview";
  const assembled = await assembleRunContext({
    traceId: "run",
    handoff,
    memories: [
      memory("p", "shared", "background", "Chinese"),
      memory("t", "thread", "task", "Current status"),
      memory("h", "thread", "history", "x".repeat(300) + privateTail, "inferred"),
      memory("s", "thread", "history", "obsolete", "stale"),
    ],
    olderMessages: [{ role: "user", id: "m", content: "What happened earlier?" }],
  });
  assert.equal(assembled.sharedBackground[0]?.text, "Chinese");
  assert.equal(assembled.currentTask[0]?.text, "Current status");
  assert.equal(assembled.handoff.lastProcessed, handoff.lastProcessed);
  assert.deepEqual(
    assembled.historyIndex.map(({ id, source, status }) => ({ id, source, status })),
    [
      { id: "h", source: "Human", status: "inferred" },
      { id: "m", source: "会话原文", status: "observed" },
    ],
  );
  assert.ok(!JSON.stringify(assembled).includes(privateTail));
});

test("conversation bounds completed turns and keeps the current tool-call group intact", () => {
  const previous = { role: "user", id: "old", content: "x".repeat(400) } as const;
  const user = { role: "user", id: "new", content: "Continue" } as const;
  const call = {
    role: "assistant",
    id: "call",
    toolCalls: [{ id: "c1", type: "function" as const, function: { name: "f", arguments: "{}" } }],
  } as const;
  const result = { role: "tool", id: "result", toolCallId: "c1", content: "done" } as const;
  const assistant = { ...call, toolCalls: [...call.toolCalls] };
  const { recent, older } = recentConversation([previous, user, assistant, result], 100);
  assert.deepEqual(older, [previous]);
  assert.deepEqual(recent, [user, assistant, result]);
});

test("history pages preserve Unicode boundaries and expose a continuation offset", () => {
  const text = `${"文".repeat(3999)}🙂尾`;
  const first = historyPage(text, 0);
  assert.equal(first.nextOffset, 3999);
  const next = historyPage(text, first.nextOffset ?? 0);
  assert.equal(first.text + next.text, text);
  assert.equal(next.nextOffset, null);
});

test("the Python assembler receives its real input contract and can trim context", async (t) => {
  const received: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ background: [], references: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const assembled = await assembleRunContext({
    sidecarUrl: `http://127.0.0.1:${address.port}`,
    traceId: "run",
    handoff,
    memories: [memory("p", "shared", "background", "Chinese")],
  });
  assert.equal(received[0]?.systemPrefix, "MyMuse 当前会话授权上下文");
  assert.ok(Array.isArray(received[0]?.background));
  assert.deepEqual(assembled.sharedBackground, []);
});
