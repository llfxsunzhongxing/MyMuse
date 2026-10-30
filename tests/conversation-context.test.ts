import assert from "node:assert/strict";
import test from "node:test";
import { conversationContextValue } from "../apps/server/src/engine/conversation.ts";

test("conversation context keeps task and history layers explicit", () => {
  const memories = [
    {
      scope: "shared" as const,
      layer: "background" as const,
      text: "PREF_CTX_20261030",
      source: "Human",
      status: "observed" as const,
    },
    {
      scope: "thread" as const,
      layer: "task" as const,
      text: "TASK_A_20261030",
      source: "Human",
      status: "observed" as const,
    },
    {
      scope: "thread" as const,
      layer: "history" as const,
      text: "HISTORY_A_20261030",
      source: "Human",
      status: "observed" as const,
    },
  ];
  const background = memories.map(
    (memory) => `[${memory.scope}/${memory.layer}] ${memory.text}（来源：${memory.source}）`,
  );
  const value = JSON.parse(
    conversationContextValue(memories, {
      stablePrefix: "Stable prefix",
      background,
      handoff: {
        lastProcessed: "",
        filesChanged: [],
        unfinished: [],
        openConclusions: [],
        updatedAt: "1970-01-01T00:00:00.000Z",
      },
      recent: [],
      references: [],
      estimatedTokens: 10,
      trimDecisions: [],
    }),
  ) as {
    memoryLayers: {
      sharedBackground: Array<{ text: string }>;
      currentTask: Array<{ text: string }>;
      threadHistory: Array<{ text: string }>;
    };
    recent: unknown[];
  };
  assert.equal(value.memoryLayers.sharedBackground[0]?.text, "PREF_CTX_20261030");
  assert.equal(value.memoryLayers.currentTask[0]?.text, "TASK_A_20261030");
  assert.equal(value.memoryLayers.threadHistory[0]?.text, "HISTORY_A_20261030");
  assert.deepEqual(value.recent, []);
});
