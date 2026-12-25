import assert from "node:assert/strict";
import test from "node:test";
import {
  expandedOrder,
  needsClarification,
  personalMatch,
  prepareTerms,
  rankLocal,
  relationAliases,
  topicAliases,
  weekdayAliases,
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
  assert(topicAliases("开会时谁替我值班").includes("顶岗"));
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

test("a subject can disambiguate the same action without transferring a decision", () => {
  for (const [q, other, match] of [
    ["海外上网手续", "国内上网手续在柜台办", "境外网络要提前开通"],
    ["借书需要什么", "借车需要驾照", "图书馆要带读者证"],
    ["老爸的手表", "母亲的手表在抽屉", "父亲的腕表送去保养"],
    ["家里断电", "单位断电打分机", "住宅停电问电工"],
  ]) {
    const rows = [other, match].map((label) => ({ label }));
    assert.equal(expandedOrder(rows, rows, q)[0], 1, q);
  }
  assert(!topicAliases("住院").includes("门诊"));
});

test("opposite commitments and travel directions do not win on shared words", () => {
  for (const [text, other, match] of [
    ["我答应替谁代班", "同事答应帮我代班", "已承诺替室友值夜班"],
    ["演唱会从哪里入场", "球赛入场走东边", "音乐会观众走南门"],
    ["北门入口", "北门出口", "车辆驶入通道在西侧"],
  ]) {
    const rows = [other, match].map((label) => ({ label }));
    assert.equal(expandedOrder(rows, rows, text)[0], 1);
  }
});

test("explicit object and kinship disambiguate matching actions, competing estimates need clarification", () => {
  for (const [question, distractor, match] of [
    ["我给姐姐买的水杯是哪种？", "给姐姐买的鞋子不是防水的", "水杯是有盖款"],
    ["表姐寄的包裹到哪了", "表妹寄的包裹已到西门", "表姐寄的快件在北门"],
    ["公交卡丢了要怎么办理", "饭卡丢失在窗口补办", "公交卡挂失可以先用服务号"],
    ["洗衣机漏水，先要检查什么？", "洗衣机漏水，换了接头还是不行", "洗衣机漏水先检查进水管"],
  ]) {
    const top = [distractor, match].map((value) => ({ value, label: value }));
    assert.equal(expandedOrder(top, top, question)[0], 1, question);
  }
  assert(
    needsClarification(
      "我买的那双球鞋什么时候能到",
      "球鞋的预计到货时间是周三",
      "球鞋的预计到货时间是周四",
    ),
  );
  assert(
    !needsClarification(
      "洗衣机漏水，先要检查什么？",
      "洗衣机漏水先检查进水管",
      "洗衣机漏水，换了接头还是不行",
    ),
  );
});

test("flag overlapping answers without treating distinct scopes as a tie", () => {
  assert(needsClarification("合唱排练几点开始", "合唱排练周六晚上八点", "合唱排练周三下午三点"));
  assert(
    !needsClarification("合唱排练周六几点开始", "合唱排练周六晚上八点", "合唱排练周三下午三点"),
  );
  assert(!needsClarification("合唱排练几点开始", "相同", "相同"));
});
