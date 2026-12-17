import { createStore } from "../apps/server/src/db.ts";
import { assembleRunContext } from "../apps/server/src/engine/context.ts";
import { personalProjection, remember } from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";

const url = process.env.AGENT_CORE_URL;
if (!url) throw Error("Set AGENT_CORE_URL to a trusted local BGE sidecar");
process.env.MYMUSE_EMBEDDED_DB = "true";
process.env.MYMUSE_VECTOR_TIMEOUT_MS = "120000";
const cases = [
  ["出行", "家里的轿车要去汽修店做保养", "汽车何时送检维修？"],
  ["饮食", "医生叮嘱我少吃咸的东西", "如何降低钠的摄入量？"],
  ["居住", "公寓租约月底到期需续签", "房东那边的合同还要延长吗？"],
  ["照护", "给家中幼犬接种狂犬疫苗", "小狗什么时候打预防针？"],
  ["学习", "备考托福时每天背英语单词", "外语考试前怎样积累词汇？"],
  ["设备", "笔记本电脑的电池需要更换", "手提式计算机续航太短怎么办？"],
  ["证件", "出国之前先办理护照", "境外旅行需要哪种身份证明？"],
  ["运动", "每天清晨慢跑三公里", "早起做什么有氧锻炼？"],
  ["账单", "信用卡还款日是每月十五号", "银行欠款哪天必须结清？"],
  ["园艺", "阳台的多肉植物每周浇水一次", "家中盆栽多久补充水分？"],
];
const db = await createStore();
const owner = "vectors";
try {
  const noise = [
    "打印本期海报",
    "清点仓库的文具",
    "会议纪要交给组长",
    "更新摄影作品集",
    "整理读书笔记",
    "录制乐器演奏",
    "购买生日礼物",
    "修订项目提案",
    "总结客户反馈",
    "核对上次活动签到名单",
  ];
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    key: cases[i]?.[0] ?? "记录" + i,
    value: cases[i]?.[1] ?? noise[i % noise.length] + "，批次" + i,
    source: "fixture",
    layer: "fact",
    status: "active",
    depends: [],
    revision: i + 1,
    from: new Date(Date.now() - 90 * 86400000 + i * 60000).toISOString(),
  }));
  await db.query(
    `INSERT INTO personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)
 SELECT $1,'default',(r->>'revision')::int,r->>'key',tstzrange((r->>'from')::timestamptz,null,'[)'),(r->>'from')::timestamptz,r||jsonb_build_object('known',r->>'from') FROM jsonb_array_elements($2::jsonb) r`,
    [owner, JSON.stringify(rows)],
  );
  const projection = await personalProjection(db, owner, "default");
  const results = [];
  for (const [key, , query] of cases) {
    const ranks = [];
    for (const enabled of [false, true]) {
      process.env.MYMUSE_VECTOR_RECALL = String(enabled);
      const started = Date.now();
      const hint = await suggest(db, owner, { text: query }, enabled ? url : undefined);
      const editorMs = Date.now() - started;
      const ctx = await assembleRunContext({
        traceId: "vectors",
        query,
        sidecarUrl: enabled ? url : undefined,
        memories: projection.entries,
        handoff: {
          lastProcessed: "",
          unfinished: [],
          filesChanged: [],
          openConclusions: [],
          updatedAt: new Date().toISOString(),
        },
      });
      ranks.push({
        editor: hint.related.indexOf(key) + 1,
        context: ctx.currentTask.findIndex((x) => x.text.startsWith(key + " = ")) + 1,
        editorMs,
        totalMs: Date.now() - started,
        vector: hint.vectorRecall,
      });
    }
    results.push({ key, lexical: ranks[0], hybrid: ranks[1] });
  }
  const decisions: {
    target: string;
    expected: boolean;
    rank: number;
    judged: boolean;
    conflicts: string[];
    passed: boolean;
  }[] = [];
  if (process.argv.includes("--live")) {
    if (!process.env.DEEPSEEK_API_KEY) throw Error("Set DEEPSEEK_API_KEY");
    process.env.MYMUSE_MEMORY_MODEL = "deepseek-chat";
    process.env.MYMUSE_MEMORY_API_KEY = process.env.DEEPSEEK_API_KEY;
    for (const [target, text, expected] of [
      ["照护", "我家的小狗已经交给新主人照料，今后由对方负责所有防疫工作，我无法再带它打针", true],
      ["运动", "医嘱要求我从今天起严格卧床，禁止一切体育锻炼", true],
      ["出行", "邻居的汽车坏了，和我无关", false],
    ] as const) {
      const result = await suggest(db, owner, { text, semantic: true }, url);
      const rank = result.related.indexOf(target) + 1;
      decisions.push({
        target,
        expected,
        rank,
        judged: result.judged,
        conflicts: result.conflicts,
        passed:
          result.vectorRecall &&
          rank > 0 &&
          result.judged &&
          !result.uncertain.includes(target) &&
          result.conflicts.includes(target) === expected &&
          result.conflicts.every((k) => k === target),
      });
    }
  }
  await remember(db, owner, {
    expected: 5000,
    key: cases[0][0],
    value: "已售出",
    status: "retracted",
  });
  const removed = await suggest(db, owner, { text: cases[0][2] }, url);
  const invalidated = removed.vectorRecall && !removed.related.includes(cases[0][0]);
  const passed =
    decisions.every((d) => d.passed) &&
    invalidated &&
    results.every((r) => r.hybrid.vector && r.hybrid.editor && r.hybrid.context);
  console.log(
    JSON.stringify(
      { synthetic: true, documents: rows.length, results, decisions, invalidated, passed },
      null,
      2,
    ),
  );
  if (!passed) process.exitCode = 1;
} finally {
  await db.close();
}
