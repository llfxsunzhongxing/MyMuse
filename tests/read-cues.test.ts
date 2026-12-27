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
test("prices keep signs, decimal places and grouping without matching a digit suffix", () => {
  for (const text of ["培训费1,280.50元", "培训费￥１，２８０．５", "培训费人民币1280.50"]) {
    const hint = bodyCues(text);
    assert(hint);
    assert(hint.spans.some((terms) => terms.includes("1280")));
    assert(hint.score("培训费报销 1280.5 元") > 0);
    for (const value of [
      "280.50元",
      "1280元",
      "1280.05元",
      "-1,280.50元",
      "1,280.500元",
      "1280美元",
    ])
      assert.equal(hint.score("培训费" + value), 0, value);
  }
  for (const price of ["培训费 1280.50元", "培训费 1,280.5元"]) {
    assert.deepEqual(bodyCues(price)?.spans, [["1280"], ["1", "280"]]);
  }
  const ticket = bodyCues("公交补票 ９．５ 元");
  assert(ticket);
  assert(ticket.score("公交补票￥9.50") > 0);
  assert.equal(ticket.score("公交补票 19.50元"), 0);
  assert.equal(ticket.score("公交补票 9.05元"), 0);
  assert.equal(ticket.score("公交补票 9.50美元"), 0);
  assert.equal(bodyCues("公交补票 0.50 元")?.score("公交补票 0.05 元"), 0);
  const debit = bodyCues("差旅冲销 -320元");
  assert(debit);
  assert(debit.score("差旅冲销￥−320.00") > 0);
  assert(debit.score("差旅冲销负 320 元") > 0);
  assert.equal(debit.score("差旅冲销320元"), 0);
  assert.equal(debit.score("差旅冲销 +320元"), 0);
  assert.equal(bodyCues("差旅冲销320.00元")?.score("差旅冲销-320元"), 0);
  assert.deepEqual(bodyCues("培训费 1,280.00元")?.spans, [["1280"], ["1", "280"]]);
  for (const text of [
    "培训费 12,80元",
    "票据 AB-2025-12345元",
    "培训费 3.280元",
    "人民币1200",
    "培训费12,34,567元",
  ])
    assert.equal(bodyCues(text), undefined, text);
});

test("calendar numbers are padded for discovery without exceeding the posting budget", () => {
  const q = bodyCues("西郊会场2026年3月7日时间：7点15分培训费1,260元");
  assert(q);
  assert(q.spans.length <= 3);
  assert(q.spans[0].includes("07") && q.spans[0].includes("03"));
  assert(
    q.score("西郊会场 2026-03-07 07:15 培训费1260元") >
      q.score("西郊会场 2026-03-07 17:15 培训费1260元"),
  );
  const raw = bodyCues("西郊2026年3月7日");
  assert.deepEqual(bodyCues("西郊2026-03-07")?.spans, raw?.spans);
  assert.deepEqual(raw?.spans, [
    ["2026", "03", "07"],
    ["2026", "3", "7"],
  ]);
});

test("longer questions retain evidence after a shared date, title and opening phrase", () => {
  const common = "2027-01-12 青松工作坊初次培训，办理入场手续";
  const clue = bodyCues(common + "前是否还要检查防护面罩？");
  assert(clue);
  const generic = common + "，随身携带证件";
  const specific = common + "前需检查防护面罩";
  assert(clue.score(specific) > clue.score(generic));
  assert.equal(clue.score(specific), clue.score(specific + "，检查防护面罩".repeat(5)));
  assert.equal(clue.score(specific.replace("01-12", "01-13")), 0);
});

test("sequence evidence must bind the direction to the action and keep date constraints", () => {
  const text = "2026-12-04 合同签署";
  const before = bodyCues(text + "前要确认的地址变更是哪次？");
  const after = bodyCues(text + "之后再确认的地址变更是哪次？");
  assert(before && after);
  const a = text + "前需确认地址变更";
  const b = text + "后需确认地址变更";
  const c = text + "。地址变更前需确认";
  assert(before.score(a) > before.score(b));
  assert(before.score(a) > before.score(c));
  assert(after.score(b) > after.score(a));
  assert(before.score(a.replace("签署前", "签署之前")) > before.score(b));
  assert.equal(after.score(b.replace("12-04", "12-05")), 0);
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
  // The first term now matches every decoy. A broad OR page alone
  // cannot recover an exact subject beyond it, even with local reranking.
  const crowded = bodyCues("2026-09-17复查电机轴承磨损的详情");
  assert(crowded);
  const topic = [...tokens("2026年09月17日复查电机轴承磨损")];
  await db.query(
    `INSERT INTO memory_projection
      (owner,agent_id,fact_key,revision,status,layer,valid_from,known_at,source,usable,content_hash,search_terms)
     SELECT CASE WHEN i=901 THEN 'other' ELSE 'shop' END,
            CASE WHEN i=902 THEN 'other' ELSE 'desk' END,'inspect'||i,i,'active','fact',
            now(),now(),'test',i<>903,'hash',CASE WHEN i<=900 THEN $1::text[] ELSE $2::text[] END
     FROM generate_series(1,904) AS i`,
    [[...tokens("2026-09-17复查报名情况")], topic],
  );
  const args: unknown[] = ["shop", "desk"];
  const focused = numericPostings(args, crowded);
  assert(focused[0].includes("cue_page"));
  const page = await db.query<{ revision: number }>(focused.join(" UNION "), args);
  const keys = new Set(page.rows.map((r) => r.revision));
  assert(keys.has(904));
  assert(!keys.has(901) && !keys.has(902) && !keys.has(903));
  assert(page.rows.length <= 3 * 96);
  const full = bodyCues("复查电机轴承2026-09-17培训费150元，10:00开始");
  assert(full && full.spans.length === 3);
  assert(!numericPostings(["shop", "desk"], full).join(" ").includes("cue_page"));

  const amounts = [
    "培训费1280.50元",
    "培训费280.50元",
    "培训费-1280.50元",
    "培训费1,280.50元",
    "培训费1280.05元",
  ];
  for (const [index, value] of amounts.entries()) {
    await db.query(
      `INSERT INTO memory_projection
        (owner,agent_id,fact_key,revision,status,layer,valid_from,known_at,source,usable,content_hash,search_terms)
       VALUES ('price','work',$1,$2,'active','fact',now(),now(),'test',true,'hash',$3::text[])`,
      ["bill" + index, index + 1, [...tokens(value)]],
    );
  }
  // Integer postings deliberately over-recall. Verify signed cents against
  // the authorized body before giving a candidate the amount bonus.
  for (const question of ["培训费￥１，２８０．５", "培训费1280.50元"]) {
    const price = bodyCues(question);
    assert(price);
    const bindings: unknown[] = ["price", "work"];
    const sql = numericPostings(bindings, price).join(" UNION ");
    const result = await db.query<{ revision: number }>(sql, bindings);
    const ids = result.rows.map((r) => r.revision).sort((a, b) => a - b);
    assert.deepEqual(ids, [1, 3, 4, 5]);
    assert.deepEqual(
      ids.filter((id) => price.score(amounts[id - 1]) > 0),
      [1, 4],
    );
  }
});
