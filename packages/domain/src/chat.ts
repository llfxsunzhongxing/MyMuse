import type { Message } from "@ag-ui/core";
import { z } from "zod";

export const chatThreadSchema = z.object({
  id: z.uuid(),
  agentId: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(80),
  isMain: z.boolean(),
  archived: z.boolean(),
  revision: z.number().int().nonnegative(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ConversationThread = z.infer<typeof chatThreadSchema>;

export interface ConversationThreadPage {
  main: ConversationThread;
  threads: ConversationThread[];
  nextCursor?: string;
}

export interface ThreadConversationSnapshot {
  thread: ConversationThread;
  messages: Message[];
}

export const threadNameSchema = z.string().trim().min(1).max(80);
export const threadPatchSchema = z
  .object({
    name: threadNameSchema.optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => value.name !== undefined || value.archived !== undefined, {
    message: "至少需要修改名称或归档状态",
  });

export const memoryScopeSchema = z.enum(["shared", "thread"]);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;
export const memoryListScopeSchema = z.enum(["shared", "thread", "all"]);
export type MemoryListScope = z.infer<typeof memoryListScopeSchema>;
