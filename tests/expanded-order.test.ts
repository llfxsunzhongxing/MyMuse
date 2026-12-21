import assert from "node:assert/strict";
import test from "node:test";
import {
  rankLocal,
  prepareTerms,
  topicAliases,
  personalMatch,
  expandedOrder,
  weekdayAliases,
  relationAliases,
} from "../apps/server/src/memory-rank.ts";

test("calendar terms expand the intended weekdays only", () => {
  assert(weekdayAliases("双休日").includes("星期六"));
  assert(weekdayAliases("周末").includes("礼拜天"));
  assert(!weekdayAliases("星期日").includes("周六"));
  assert.deepEqual(weekdayAliases("下个月"), []);
});
test("maternal and paternal relatives do not share aliases", () => {
  assert.deepEqual(relationAliases("外祖母"), ["外婆", "姥姥", "外祖母"]);
  assert(!relationAliases("奶奶").includes("外婆"));
  assert(relationAliases("姥爷").includes("外祖父"));
  assert(!relationAliases("外祖父").includes("爷爷"));
});
test("expanded ordering only permutes candidates and respects concentrated evidence", () => {
  const top = ["课程", "通知", "库存", "摄影", "星期三钢琴课", "星期二钢琴课"].map((label) => ({
    label,
  }));
  const before = structuredClone(top);
  const order = expandedOrder(top, [top[4], top[5]], "周三钢琴");
  assert.equal(order[0], 4);
  assert.deepEqual([...order].sort(), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(top, before);
  assert.deepEqual(expandedOrder(top, [], "不存在"), [0, 1, 2, 3, 4, 5]);
});

test("expanded queries preserve verbatim values even when they have low lexical priority", () => {
  const text = "周四晚上去社区上课";
  const top = ["星期四社区上课", text].map((value) => ({ label: value, value }));
  assert.deepEqual(expandedOrder(top, [top[0]], text), [1, 0]);
});

test("explicit weekday and family evidence breaks ties without discarding alternatives", () => {
  for (const [query, other, match] of [
    ["周三提交", "星期四提交", "星期三提交"],
    ["外婆地址", "祖母地址", "外祖母地址"],
  ]) {
    const top = [{ label: other }, { label: match }];
    assert.deepEqual(expandedOrder(top, top, query), [1, 0]);
  }
});

test("topic weighting stays identical with packed postings and scanning", () => {
  const rows = ["厨房维修", "家电故障", "更换灯泡", "售后联系"].map((label) => ({
    label,
    score: 0,
  }));
  const terms = new Set(topicAliases("冰箱报修"));
  const query = [...terms].join(" ");
  const scan = new Float64Array(rows.length);
  const indexed = new Float64Array(rows.length);
  rankLocal(query, structuredClone(rows), undefined, true, scan, terms);
  rankLocal(query, rows, prepareTerms(rows), true, indexed, terms);
  assert.deepEqual(indexed, scan);
  assert(indexed[0] > 0 && indexed[2] === 0);
  assert.deepEqual(topicAliases("下周二来开会"), []);
});

test("first person boosts need a topic and must not conflate household members", () => {
  const question = "我的饮食禁忌";
  const anchors = new Set(topicAliases(question));
  assert(personalMatch(question, "医生建议我避免某些食物", anchors));
  for (const other of [
    "我的流感疫苗",
    "我妈饮食",
    "我的同事过敏",
    "朋友食物过敏",
    "我们避免熬夜",
  ]) {
    assert(!personalMatch(question, other, anchors));
  }
  assert(!personalMatch("我妈的饮食", "本人饮食", anchors));
  assert(!personalMatch(question, "本人饮食", new Set()));
});

test("the subject of an expanded lookup matters even with the same action", () => {
  for (const [question, other, expected] of [
    ["网费在哪缴", "手机话费线上充值", "宽带可以在大厅办理"],
    ["家里净水器维护", "办公室净水器由物业管理", "厨房水龙头下面有滤芯"],
    ["办公室公用设备", "家里有一台设备", "由前台登记"],
    ["沙发怎么修", "杯子破损可维修", "家具可送回店里处理"],
    ["孩子的疫苗", "我已打针", "女儿完成接种"],
    ["给猫看病", "狗狗去医院", "猫咪在门诊"],
    ["住宅电费", "商铺电表", "居民用电"],
    ["演唱会入口", "球赛入场", "乐队巡演检票区"],
  ]) {
    const top = [other, expected].map((value) => ({ label: value, value }));
    assert.deepEqual(expandedOrder(top, top, question), [1, 0]);
  }
});
