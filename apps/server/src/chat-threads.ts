import { randomUUID } from "node:crypto";
import { type Message, MessageSchema } from "@ag-ui/core";
import { z } from "zod";
import {
  type ConversationThread,
  type ConversationThreadPage,
  type ThreadConversationSnapshot,
  threadNameSchema,
  threadPatchSchema,
} from "../../../packages/domain/src/chat.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

type ThreadRow = {
  id: string;
  agent_id: string;
  name: string;
  is_main: boolean;
  archived: boolean;
  revision: string | number;
  created_at: string | Date;
  updated_at: string | Date;
};

type Cursor = { updatedAt: string; id: string };
const DEFAULT_AGENT = "default";
const DEFAULT_NAME = "新会话";
const MAIN_NAME = "主对话";

const iso = (value: string | Date) => new Date(value).toISOString();
const threadIdSchema = z.uuid();
const messageListSchema = z.array(z.unknown()).max(1000);

function parseMessages(value: unknown): Message[] {
  const messages = messageListSchema.parse(value);
  for (const message of messages) MessageSchema.parse(message);
  return messages as Message[];
}

function mapThread(row: ThreadRow): ConversationThread {
  return {
    id: row.id,
    agentId: row.agent_id,
    name: row.name,
    isMain: row.is_main,
    archived: row.archived,
    revision: Number(row.revision),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function encodeCursor(row: ThreadRow) {
  return Buffer.from(
    JSON.stringify({ updatedAt: iso(row.updated_at), id: row.id }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(value?: string): Cursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    return {
      updatedAt: z.iso.datetime({ offset: true }).parse(parsed.updatedAt),
      id: threadIdSchema.parse(parsed.id),
    };
  } catch {
    throw new AppError("会话分页游标无效。", 422);
  }
}

function firstUserTitle(messages: Message[]) {
  const message = messages.find(
    (item) => item.role === "user" && typeof item.content === "string" && item.content.trim(),
  );
  if (!message || typeof message.content !== "string") return null;
  return message.content.replace(/\s+/g, " ").trim().slice(0, 40) || null;
}

export class ThreadRevisionConflict extends Error {
  constructor(readonly currentRevision: number) {
    super("该会话已在其他标签页更新，请重新加载后再试。");
  }
}

export class ChatThreadService {
  constructor(
    private readonly db: Store,
    private readonly publish: (
      owner: string,
      type: string,
      payload: Record<string, unknown>,
      traceId: string,
    ) => Promise<unknown>,
  ) {}

  private async row(owner: string, agentId: string, id: string) {
    const parsed = threadIdSchema.safeParse(id);
    if (!parsed.success) throw new AppError("会话 ID 无效。", 422);
    const result = await this.db.query<ThreadRow>(
      `SELECT id,agent_id,name,is_main,archived,revision,created_at,updated_at
       FROM conversation_threads WHERE owner=$1 AND agent_id=$2 AND id=$3`,
      [owner, agentId, parsed.data],
    );
    return result.rows[0] ?? null;
  }

  async ensureMain(
    owner: string,
    traceId: string,
    agentId = DEFAULT_AGENT,
    emit = true,
  ): Promise<ConversationThread> {
    const inserted = await this.db.query<ThreadRow>(
      `INSERT INTO conversation_threads(owner,agent_id,id,name,is_main,archived)
       SELECT $1,$2,$3,$4,true,false
       WHERE NOT EXISTS (
         SELECT 1 FROM conversation_threads WHERE owner=$1 AND agent_id=$2 AND is_main
       )
       ON CONFLICT DO NOTHING
       RETURNING id,agent_id,name,is_main,archived,revision,created_at,updated_at`,
      [owner, agentId, randomUUID(), MAIN_NAME],
    );
    const result = await this.db.query<ThreadRow>(
      `SELECT id,agent_id,name,is_main,archived,revision,created_at,updated_at
       FROM conversation_threads WHERE owner=$1 AND agent_id=$2 AND is_main`,
      [owner, agentId],
    );
    const row = result.rows[0];
    if (!row) throw new AppError("无法创建主对话。", 503);
    if (inserted.rows[0] && emit) {
      await this.publish(owner, "chat.thread.created", { id: row.id, isMain: true }, traceId);
    }
    return mapThread(row);
  }

  async list(
    owner: string,
    options: { archived: boolean; cursor?: string; limit?: number; traceId: string },
  ): Promise<ConversationThreadPage> {
    const main = await this.ensureMain(owner, options.traceId);
    const limit = Math.min(50, Math.max(1, options.limit ?? 20));
    const cursor = decodeCursor(options.cursor);
    const result = await this.db.query<ThreadRow>(
      `SELECT id,agent_id,name,is_main,archived,revision,created_at,updated_at
       FROM conversation_threads
       WHERE owner=$1 AND agent_id=$2 AND is_main=false AND archived=$3
         AND ($4::timestamptz IS NULL OR (updated_at,id) < ($4::timestamptz,$5::uuid))
       ORDER BY updated_at DESC,id DESC LIMIT $6`,
      [
        owner,
        main.agentId,
        options.archived,
        cursor?.updatedAt ?? null,
        cursor?.id ?? null,
        limit + 1,
      ],
    );
    const rows = result.rows.slice(0, limit);
    return {
      main,
      threads: rows.map(mapThread),
      nextCursor:
        result.rows.length > limit && rows.at(-1)
          ? encodeCursor(rows.at(-1) as ThreadRow)
          : undefined,
    };
  }

  async get(owner: string, id: string, agentId = DEFAULT_AGENT) {
    const row = await this.row(owner, agentId, id);
    if (!row) throw new AppError("未找到该会话。", 404);
    return mapThread(row);
  }

  async create(owner: string, input: { name?: string }, traceId: string, agentId = DEFAULT_AGENT) {
    const name = input.name === undefined ? DEFAULT_NAME : threadNameSchema.parse(input.name);
    const row = await this.db.query<ThreadRow>(
      `INSERT INTO conversation_threads(owner,agent_id,id,name,is_main,archived)
       VALUES($1,$2,$3,$4,false,false)
       RETURNING id,agent_id,name,is_main,archived,revision,created_at,updated_at`,
      [owner, agentId, randomUUID(), name],
    );
    const thread = mapThread(row.rows[0] as ThreadRow);
    await this.publish(owner, "chat.thread.created", { id: thread.id, isMain: false }, traceId);
    return thread;
  }

  async patch(owner: string, id: string, input: unknown, traceId: string, agentId = DEFAULT_AGENT) {
    const current = await this.row(owner, agentId, id);
    if (!current) throw new AppError("未找到该会话。", 404);
    if (current.is_main) throw new AppError("主对话不能重命名或归档。", 409);
    const patch = threadPatchSchema.parse(input);
    const name = patch.name === undefined ? current.name : threadNameSchema.parse(patch.name);
    const archived = patch.archived ?? current.archived;
    const result = await this.db.query<ThreadRow>(
      `UPDATE conversation_threads SET name=$4,archived=$5,updated_at=now()
       WHERE owner=$1 AND agent_id=$2 AND id=$3
       RETURNING id,agent_id,name,is_main,archived,revision,created_at,updated_at`,
      [owner, agentId, current.id, name, archived],
    );
    const thread = mapThread(result.rows[0] as ThreadRow);
    await this.publish(
      owner,
      patch.archived === undefined ? "chat.thread.updated" : "chat.thread.archived",
      { id: thread.id, archived: thread.archived, name: thread.name },
      traceId,
    );
    return thread;
  }

  async snapshot(
    owner: string,
    id: string,
    agentId = DEFAULT_AGENT,
  ): Promise<ThreadConversationSnapshot> {
    const thread = await this.get(owner, id, agentId);
    const result = await this.db.query<{ messages: unknown }>(
      `SELECT messages FROM conversation_snapshots
       WHERE owner=$1 AND agent_id=$2 AND thread_id=$3`,
      [owner, agentId, thread.id],
    );
    const messages = parseMessages(result.rows[0]?.messages ?? []);
    return { thread, messages };
  }

  async saveMessages(
    owner: string,
    id: string,
    input: { messages: unknown[]; expectedRevision: number },
    traceId: string,
    agentId = DEFAULT_AGENT,
  ) {
    const messages = parseMessages(input.messages);
    const current = await this.row(owner, agentId, id);
    if (!current) throw new AppError("未找到该会话。", 404);
    if (current.archived) throw new AppError("归档会话只能查看，恢复后才能继续。", 409);
    if (Number(current.revision) !== input.expectedRevision)
      throw new ThreadRevisionConflict(Number(current.revision));
    const generatedName =
      current.is_main || current.name !== DEFAULT_NAME ? null : firstUserTitle(messages);
    const result = await this.db.query<ThreadRow>(
      `WITH updated AS (
         UPDATE conversation_threads
         SET revision=revision+1,
             updated_at=now(),
             name=CASE WHEN $6::text IS NOT NULL THEN $6::text ELSE name END
         WHERE owner=$1 AND agent_id=$2 AND id=$3 AND revision=$4 AND archived=false
         RETURNING owner,id,agent_id,name,is_main,archived,revision,created_at,updated_at
       ), saved AS (
         INSERT INTO conversation_snapshots(owner,agent_id,thread_id,messages,updated_at)
         SELECT owner,agent_id,id,$5::jsonb,now() FROM updated
         ON CONFLICT(owner,agent_id,thread_id)
         DO UPDATE SET messages=excluded.messages,updated_at=now()
         RETURNING thread_id
       )
       SELECT updated.* FROM updated JOIN saved ON saved.thread_id=updated.id`,
      [owner, agentId, current.id, input.expectedRevision, JSON.stringify(messages), generatedName],
    );
    if (!result.rows[0]) {
      const latest = await this.row(owner, agentId, current.id);
      if (!latest) throw new AppError("未找到该会话。", 404);
      if (latest.archived) throw new AppError("归档会话只能查看，恢复后才能继续。", 409);
      throw new ThreadRevisionConflict(Number(latest.revision));
    }
    const thread = mapThread(result.rows[0]);
    await this.publish(
      owner,
      "chat.thread.messages",
      { id: thread.id, revision: thread.revision },
      traceId,
    );
    return thread;
  }
}

export { DEFAULT_AGENT as CHAT_DEFAULT_AGENT };
