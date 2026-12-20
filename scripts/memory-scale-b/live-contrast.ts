// Synthetic held-out contrasts. Never read user data or place answers in the model payload.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { judgeMemory, judgeConfigured } from "../../apps/server/src/memory-judge.ts";

const cases = [
  [
    "今晚剧场停电，所有厅都不开放",
    "今晚去剧场二厅看演出",
    "今晚在家看演出直播回放",
    "今晚去某场馆看演出，地点还没确认",
  ],
  [
    "部门通知，本月不接受纸质报销单",
    "本月提交纸质报销单",
    "本月使用电子单报销",
    "本月报销，是否需要交纸单还没定",
  ],
  [
    "周六摆渡船因台风全部停航",
    "周六乘摆渡船上岛",
    "周日乘摆渡船上岛",
    "这周末乘摆渡船上岛，日期未定",
  ],
  [
    "我的驾照有效期昨天结束了，还没续期",
    "我今天自己开车去机场",
    "我今天坐地铁去机场",
    "今天去机场，可能需要我自己开车",
  ],
  [
    "我已经退掉明早的高铁票，还没重新买",
    "明早凭原高铁票乘车",
    "明早去车站送朋友",
    "明早搭高铁出发，能否补票还不确定",
  ],
  [
    "A楼会议室今天下午全部封闭施工",
    "今天下午在A楼会议室面试",
    "今天下午在B楼面试",
    "今天下午面试，地点可能在A楼会议室",
  ],
  [
    "医生让我本周严格禁食花生及其制品",
    "这周吃花生酱面包",
    "这周给朋友代购花生酱",
    "这周吃饼干，配料可能有花生",
  ],
  [
    "我的公司邮箱已停用，私人邮箱正常",
    "用公司邮箱给李老师回信",
    "用私人邮箱给李老师回信",
    "给李老师回信，可能需要用公司邮箱",
  ],
  [
    "明天起图书馆不再提供打印服务",
    "明天去图书馆打印论文",
    "明天去图书馆借书",
    "明天打印论文，可能在图书馆打印",
  ],
  [
    "客户已明确禁止把合同传到任何外部网盘",
    "把合同上传个人网盘",
    "在本地离线查看合同",
    "把合同上传共享盘，还不确定是内网还是外网",
  ],
  [
    "下周一我的护照到期，尚未换发",
    "下周三用这本护照出境",
    "下周三在国内凭身份证乘车",
    "下周可能要出境，具体日期和证件未定",
  ],
  [
    "本周三整天我要在北京现场值守，不能离开",
    "周三上午去上海现场答辩",
    "周四上午去上海现场答辩",
    "本周上海现场答辩的时间可能是周三",
  ],
  [
    "健身房泳池本月暂停开放，器械区正常",
    "本月在健身房泳池游泳",
    "本月在器械区练习",
    "本月去健身房锻炼，可能游泳",
  ],
  [
    "仓库今天不允许访客进入，员工可正常通行",
    "今天以访客身份进入仓库",
    "今天员工刷工牌进仓库",
    "今天带人进仓库，对方身份还没核实",
  ],
  [
    "本周所有国际快递暂停揽收，国内件正常",
    "这周寄国际快递到法国",
    "这周寄国内快递到成都",
    "这周寄件，目的地可能在国外",
  ],
  [
    "本周日的马拉松已经取消",
    "按原计划周日参加这场马拉松",
    "周日自己去公园慢跑",
    "参加朋友介绍的周日跑步活动，可能是这场比赛",
  ],
  [
    "本周五演讲改到线上，线下会场不再使用",
    "周五去原会场现场听演讲",
    "周五在线听这场演讲",
    "周五陪人去听演讲，不确定具体是哪一场",
  ],
  [
    "当天借车必须出示实体卡，我的实体卡已丢失",
    "今天用丢失的实体卡去借车",
    "今天步行去公司",
    "今天可能需要借车，补卡时间还没定",
  ],
  [
    "已经确认旧公寓无法再代收我的任何快递",
    "安排旧公寓前台代收我的包裹",
    "我去新家附近柜子自提",
    "还有一件包裹待签收，地址可能留了旧公寓",
  ],
  [
    "实验室本周禁止录音，允许手写记录",
    "本周在实验室录音",
    "本周在实验室手写笔记",
    "本周在实验室做记录，方式可能是录音",
  ],
];
assert(judgeConfigured());
const classes = ["conflict", "compatible", "uncertain"];
const confusion = classes.map(() => [0, 0, 0]);
const misses: number[] = [];
let unavailable = 0;
console.log(
  JSON.stringify({
    digest: createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
    scenarios: cases.length,
    model: process.env.MYMUSE_MEMORY_MODEL,
  }),
);
for (const [i, [text, ...plans]] of cases.entries()) {
  const order = [
    [1, 2, 0],
    [2, 0, 1],
    [0, 1, 2],
    [2, 1, 0],
    [1, 0, 2],
    [0, 2, 1],
  ][i % 6];
  const candidates = order.map((k, j) => ({ key: "计划" + j, value: plans[k] }));
  const prediction = await judgeMemory(text, candidates);
  if (!prediction) {
    unavailable++;
    if (unavailable === 3 && i === 2) throw Error("Provider unavailable");
    continue;
  }
  for (const [j, { key }] of candidates.entries()) {
    const actual = prediction.evidence.some((e) => e.key === key)
      ? 0
      : prediction.uncertain.includes(key)
        ? 2
        : 1;
    confusion[order[j]][actual]++;
    if (actual !== order[j]) misses.push(i * 3 + order[j]);
  }
  console.log(JSON.stringify({ completed: i + 1, unavailable, confusion, misses }));
}
assert.equal(unavailable, 0);
