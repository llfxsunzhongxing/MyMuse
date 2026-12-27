import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import { tokens } from "../apps/server/src/memory-rank.ts";
import { numericPostings } from "../apps/server/src/pg-lookup.ts";
import { readConstraints } from "../apps/server/src/read-constraints.ts";
import { bodyCues } from "../apps/server/src/read-cues.ts";
import { acceptableCue } from "../scripts/memory-scale-b/cue-guard.ts";

test("body dates, prices and clocks are lexical evidence and do not set validity", () => {
  const q = "能帮我看看去年 2026年1月9日 08:15 那个西郊会场的活动吗";
  const hints = bodyCues(q);
  assert(hints);
  assert.equal(readConstraints(q).day, undefined);
  assert.equal(readConstraints("2026年1月9日生效的记录").day, "2026-01-09");
  const both = hints.score("西郊会场预约 2026-01-09 08:15");
  assert(both > hints.score("西郊会场预约 2026-01-09 10:30"));
  assert(both > hints.score("西郊会场预约 2026-09-01 08:15"));
  assert.equal(hints.score("资料 2026-01-09 08:15"), 0);
  assert.equal(hints.score("西郊会场预约 2026-09-01"), 0);
  const price = bodyCues("培训费是３２０元的报销有消息了吗");
  assert(price);
  assert(price.score("培训费 320.00 元") > price.score("培训费 1320元"));
  assert.equal(price.score("培训费的记录 320"), 0);
});
test("unsupported input cannot expand into large numeric pools", () => {
  for (const q of [
    "2025-02-29 预约",
    "2025-12-31",
    "AB-2025-08890 报销",
    "13:24 地点",
    "2025-04-01" + "长".repeat(200),
    "12元 13元 14元 15元 16元 领取",
  ]) {
    assert.equal(bodyCues(q), undefined);
  }
  const hints = bodyCues("我付了15元、16元、17元、18元，能查下金额吗");
  assert(hints && hints.spans.length <= 3 && hints.lexical.length <= 32);
});
test("question author cannot expose identifiers or join an adjacent day and hour", () => {
  const body = "2025-10-31 07:30 去书院送花";
  assert(acceptableCue(body, "能查查2025-10-31给书院送花的事吗？"));
  for (const q of [
    "书院送花的凭证是AB-2025-12345吗",
    "2025-10-31 我在书院花了180元吗？",
    "书院送花的记录可以找出来吗？",
    "这条题目里有某单号 2025-10-31 去书院吗",
  ]) {
    assert(!acceptableCue(body, q));
  }
});

test("a subject AFTER the numeric page boundary is found in scope; generic words do not rank it", async (t) => {
  const cues = bodyCues("请帮我看看2026-05-21的工坊定金已经退回了吗？");
  assert(cues);
  assert(cues.subjects.length <= 5 && cues.subjects.includes("工坊"));
  assert.equal(cues.score("大家已经收到2026-05-21的通知了吗？"), 0);
  assert(cues.score("工坊定金将在2026-05-21退回") > cues.score("工坊将在2026-05-21开门"));
  const db = await createStore();
  t.after(() => db.close());
  await db.query("ALTER TABLE memory_projection ADD COLUMN search_terms text[]");
  const story = [...tokens("工坊定金将在2026-05-21退回")];
  await db.query(
    `
    INSERT INTO memory_projection
      (owner,agent_id,fact_key,revision,status,layer,valid_from,known_at,source,usable,content_hash,search_terms)
    SELECT CASE WHEN i=901 THEN 'other' ELSE 'one' END,
           CASE WHEN i=902 THEN 'other' ELSE 'work' END, 'item'||i,i,
           'active','fact',now(),now(),'test',i<>903,'hash',
           CASE WHEN i<=900 THEN $1::text[] WHEN i=904 THEN $2::text[] ELSE $3::text[] END
      FROM generate_series(1,905) i`,
    [[...tokens("2026-05-21放学去看绘画展")], [...tokens("工坊定金将在2026-06-21退回")], story],
  );
  const params: unknown[] = ["one", "work"];
  const postings = numericPostings(params, cues);
  const { rows } = await db.query(postings.join(" UNION "), params);
  assert.deepEqual(rows, [{ revision: 905 }]);
});
