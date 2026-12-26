// A clarification narrows a read, never grants authority. The client returns
// ordinary AG-UI messages. The opaque assistant message ID binds the preceding
// exchange to its scope and version. No prompt or answer is stored by this layer.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Message } from "@ag-ui/core";
import type { Store } from "../db.ts";
import { memoryReadCurrent } from "../pg-lookup.ts";
import { isoDay, type ReadFilters } from "../read-constraints.ts";
import { boundedReadReply, readNote } from "./bounded-read.ts";

const maxDepth = 3;
const ttl = 15 * 60 * 1000;
const marker = "mread1.";
const invalid = readNote + "这次补充无法与上一轮核对，请带上原问题重新查询。";
const stale = readNote + "记录已经变化或查阅时间已过，请重新查询。";
const form = readNote + "请单独补充编号、日期、完整名称或带引号的原文，保留上一轮的查询条件。";
const explicit =
  /^(?:补充|我指的是|我说的是)\s*(?:(?:业务)?编号|生效日|日期|名称|原文|[a-z]{2}-\d{4}-\d{5}|\d{4}[-年])/iu;
const loose =
  /^(?:业务编号|编号|日期|生效日|名称|原文|[a-z]{2}-\d{4}-\d{5}|\d{4}[-年]\d{1,2}[-月]\d{1,2})/iu;

// Use the same grammar at routing and selection. Routing accepts a prefix
// (including a trailing command), but selection accepts only a complete choice.
const choiceVerb = /^(?:(?:我)?(?:想看|选择|就选|选|查看|看|要|指的是|说的是)\s*)/u;
const ordinal = /^第\s*[\d一二三四五六七八九十]/u;
function choiceText(raw: string) {
  return raw.normalize("NFKC").trim().replace(choiceVerb, "");
}
function selection(raw: string, verified: string) {
  const rows = [
    ...verified.matchAll(/^查看记录「([\p{L}\p{N}_.:-]{1,80})」版本 ([1-9]\d{0,15})$/gmu),
  ];
  const pointer = raw.trim().replace(/。$/u, "");
  const m = /^(?:第\s*([一二三四五1-5])\s*(?:条|个|项)|([一二三四五1-5]))[。.!]?$/u.exec(
    choiceText(raw),
  );
  const number = m?.[1] ?? m?.[2];
  const choice = number
    ? rows[(Number(number) || "一二三四五".indexOf(number) + 1) - 1]
    : rows.find((row) => row[0] === pointer);
  if (choice && Number.isSafeInteger(Number(choice[2])))
    return { key: choice[1], revision: Number(choice[2]) };
}

function filter(raw: string): ReadFilters | undefined {
  const source = raw
    .trim()
    .replace(/^(?:补充|我指的是|我说的是)\s*/u, "")
    .replace(/[。.]$/u, "")
    .trim();
  const id = /^(?:(?:业务)?编号\s*(?:为|是|:|：|#)?\s*)?([a-z]{2}-\d{4}-\d{5})$/iu.exec(source);
  if (id) return { businessId: id[1].toLowerCase() };
  const day =
    /^(?:(?:日期|生效日期?)\s*(?:为|是|:|：)?\s*)?(\d{4})(?:-(\d{1,2})-(\d{1,2})|年(\d{1,2})月(\d{1,2})日)$/u.exec(
      source,
    );
  if (day) {
    const value = isoDay(day[1], day[2] ?? day[4], day[3] ?? day[5]);
    return value ? { day: value } : undefined;
  }
  const name = /^名称\s*(?:为|是|:|：)?\s*([\p{L}\p{N}_.:-]{1,80})$/u.exec(source);
  if (name) return { key: name[1] };
  const quote =
    /^原文\s*(?:为|是|:|：)?\s*(?:「([^「」“”"\r\n]{8,120})」|“([^「」“”"\r\n]{8,120})”|"([^「」“”"\r\n]{8,120})")$/u.exec(
      source,
    );
  if (quote) return { quote: quote[1] ?? quote[2] ?? quote[3] };
}

export function followsRead(messages: Message[], pendingOnly = false) {
  const prior = messages.at(-2),
    last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return false;
  const raw = last.content.trim();
  const choice = choiceText(raw);
  return (
    (!pendingOnly && (explicit.test(raw) || ordinal.test(choice))) ||
    (prior?.role === "assistant" &&
      (prior.id.startsWith(marker) ||
        (typeof prior.content === "string" &&
          prior.content.startsWith(readNote) &&
          prior.content.includes("多条记录可能匹配"))) &&
      (explicit.test(raw) ||
        loose.test(raw) ||
        ordinal.test(choice) ||
        /^[\d一二三四五六七八九十]{1,2}(?:$|[\s。，,.!！])/u.test(choice) ||
        (choiceVerb.test(raw) && /^[\d一二三四五六七八九十]/u.test(choice)) ||
        raw.startsWith("补充") ||
        raw.startsWith("查看记录「")))
  );
}

export async function boundedReadTurn(
  db: Store,
  owner: string,
  agentId: string,
  thread: string,
  messages: Message[],
  url: string | undefined,
  signingKey: Uint8Array,
  clock: () => number = Date.now,
) {
  let messageId: string = randomUUID();
  const finish = (reply: string) => ({ reply, messageId });
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string" || last.content.length > 800)
    return finish(form);
  const sign = (header: string, chain: Message[], reply: string) =>
    createHmac("sha256", signingKey)
      .update(
        JSON.stringify([
          "read-clarification-v1",
          owner,
          agentId,
          thread,
          header,
          chain.map((m) => [m.role, m.id, m.content]),
          reply,
        ]),
      )
      .digest("base64url");
  let query = last.content;
  let chain = [last] as Message[];
  const filters: ReadFilters = {};
  let expected: number | undefined;
  let selectedRevision: number | undefined;
  let expires = clock() + ttl;
  if (followsRead(messages)) {
    const prior = messages.at(-2);
    if (prior?.role !== "assistant" || typeof prior.content !== "string") return finish(invalid);
    const match =
      /^(mread1\.([1-3])\.(\d{1,10})\.(\d{13})\.(\d{13})\.[a-zA-Z0-9_-]{16})\.([a-zA-Z0-9_-]{43})$/u.exec(
        prior.id,
      );
    if (!match) return finish(invalid);
    const [, head, depth, rev, issued, until, tag] = match;
    const count = Number(depth);
    chain = messages.slice(-2 * count - 1);
    const first = chain[0];
    if (
      chain.length !== 2 * count + 1 ||
      first.role !== "user" ||
      typeof first.content !== "string" ||
      chain.some(
        (m, i) =>
          m.role !== (i % 2 ? "assistant" : "user") ||
          typeof m.content !== "string" ||
          m.id.length > 512,
      ) ||
      !timingSafeEqual(Buffer.from(sign(head, chain.slice(0, -2), prior.content)), Buffer.from(tag))
    )
      return finish(invalid);
    expires = Number(until);
    expected = Number(rev);
    if (
      expires <= clock() ||
      expires > clock() + ttl ||
      !(await memoryReadCurrent(db, owner, agentId, {
        revision: expected,
        instant: new Date(Number(issued)).toISOString(),
        boundary: new Date(expires).toISOString(),
      }))
    )
      return finish(stale);
    query = first.content;
    // Parse only the user's refinements. A position can reference the
    // exact menu already signed above, never an unverified or reranked list.
    for (let i = 2; i < chain.length; i += 2) {
      if (i === chain.length - 1) {
        const selected = selection(last.content, prior.content);
        if (selected) {
          if (filters.key && filters.key !== selected.key) return finish(invalid);
          filters.key = selected.key;
          selectedRevision = selected.revision;
          break;
        }
      }
      const next = filter(chain[i].content as string);
      if (!next || Object.keys(next).some((field) => field in filters)) return finish(form);
      Object.assign(filters, next);
    }
  }
  const depth = (chain.length + 1) / 2;
  const reply = await boundedReadReply(db, owner, agentId, query, url, {
    filters,
    expected,
    selectedRevision,
    offer:
      depth <= maxDepth && chain.every((m) => m.id.length <= 512)
        ? (reply, state) => {
            const start = Date.parse(state.instant);
            const end = state.boundary ? Math.min(expires, Date.parse(state.boundary)) : expires;
            if (
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start >= end ||
              clock() >= end
            )
              return;
            const head = [
              marker.slice(0, -1),
              depth,
              state.revision,
              start,
              end,
              randomBytes(12).toString("base64url"),
            ].join(".");
            messageId = head + "." + sign(head, chain, reply);
          }
        : undefined,
  });
  if (expected !== undefined && clock() >= expires) return finish(stale);
  return finish(reply);
}
