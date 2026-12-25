// Synthetic field notes use complete, non-repeated statements grounded in
// the same subject. No real messages, recipients or document identifiers.
import type { Domain } from "./generator.ts";
import type { Rng } from "./rng.ts";

type Context = {
  originals: string[];
  references: string[];
  fields: string[];
  traps: string[];
  actions: string[];
};
const contexts: Record<Domain, Context> = {
  schedule: {
    originals: ["日历详情", "组织方的邀请函", "最新的通知", "主办方留言"],
    references: ["群里的截图", "最初的会议提醒", "同事转发的邮件", "上周的日程表"],
    fields: ["组织人", "活动名称", "时区", "参与名单", "日期", "场地安排"],
    traps: [
      "转发消息带着原来的日历附件",
      "同一主题有两次邀请",
      "手机只显示了开始时间",
      "远程参会者使用另一个时区",
    ],
    actions: ["替我回复邀请", "改动原有的硬性日程", "通知所有参加者", "预订会议室"],
  },
  expense: {
    originals: ["财务系统的明细页", "财务专员的答复", "费用登记单", "财务归档的凭证"],
    references: ["月底汇总表", "同事的报销示例", "个人记账本", "上月的通知"],
    fields: ["费用类别", "发生月份", "所属部门", "经办人", "核算口径", "关联项目"],
    traps: [
      "跨月费用有两个可选日期",
      "报表汇总了多个部门",
      "同一行程有几张同额发票",
      "原始凭证和申请单分开保存",
    ],
    actions: ["重复提交票据", "将额度转给其他项目", "联系财务催办", "修改现有申请"],
  },
  travel: {
    originals: ["本人确认的信息", "最新的行程备注", "出行档案", "行程关联的联系卡"],
    references: ["历史定位", "之前的路线截图", "酒店发来的旧消息", "常用地址列表"],
    fields: ["联系人", "适用日期", "服务地点", "所在城市", "备注", "联系途径"],
    traps: [
      "两个园区的入口同名",
      "地图给出了附近的另一个地点",
      "代收人只在部分日期有空",
      "地址簿里还保留着旧的联系方式",
    ],
    actions: ["联系收件人", "改动常用地址", "修改预订", "把定位发给别人"],
  },
  project: {
    originals: ["当前版本的交付清单", "负责人签字的记录", "项目库内的变更单", "项目经理的交接表"],
    references: ["群里的文件副本", "讨论会纪要", "上次评审的手稿", "本地下载的压缩包"],
    fields: ["文档名称", "版本标记", "关联任务", "维护人", "项目简称", "审核状态"],
    traps: [
      "测试分支和正式分支都保留了同名文件",
      "引用的文档有多个历史版本",
      "接手人还在看旧的工作清单",
      "同一项目包含两条交付线",
    ],
    actions: ["发布到正式环境", "覆盖团队共享的文档", "代为签字验收", "修改项目截止时间"],
  },
  health: {
    originals: [
      "本人核对过的记录",
      "最近的个人健康笔记",
      "家庭健康档案中的原始条目",
      "已确认的日常记录",
    ],
    references: ["家人的留言", "上个月的简略笔记", "日历里的旧提醒", "聊天时的推测"],
    fields: ["涉及的人", "记录日期", "适用范围", "确认来源", "原始措辞", "限制条件"],
    traps: [
      "家人也有名字相似的记录",
      "有些限制只在恢复期间有效",
      "聊天摘要省略了否定词",
      "过去的安排只适用于当时的情况",
    ],
    actions: [
      "替我做健康决定",
      "自行改变既定照护安排",
      "将健康情况发给他人",
      "拿另一位家人的经验来替换这条记录",
    ],
  },
  family: {
    originals: [
      "家庭备忘录的原文",
      "当事人的直接答复",
      "本人整理的私人笔记",
      "家庭共享清单中的对应条目",
    ],
    references: ["群里转述的话", "过节时的旧安排", "聊天摘要", "亲友上次提到的计划"],
    fields: ["当事人的称呼", "涉及的人", "留言时间", "家庭关系", "确认来源", "适用场景"],
    traps: [
      "两位亲友的昵称相同",
      "对话中的代词指向另一位家人",
      "一次性的请求容易被记成长期安排",
      "转述时漏了前面的条件",
    ],
    actions: [
      "把个人信息转发到群里",
      "替其他人作出承诺",
      "修改所有同名联系人",
      "未经确认直接联系当事人",
    ],
  },
  shopping: {
    originals: ["商户的业务明细", "客服确认的工单", "个人账户中的记录", "平台的服务详情"],
    references: ["付款时的截图", "商户的宣传页", "上一次咨询的答复", "购物清单上的草稿"],
    fields: ["商家名称", "服务项目", "登记日期", "所属账户", "业务状态", "凭证编号"],
    traps: [
      "同一家店有两笔近似记录",
      "页面默认打开最近的另一笔业务",
      "旧的优惠规则仍能从历史链接打开",
      "家庭共用设备上登录过不同账号",
    ],
    actions: ["再次付款", "向商户提交申请", "更改付款方式", "替我接受新的服务条款"],
  },
  learning: {
    originals: ["个人学习计划", "课程主页的记录", "最近核对过的学习笔记", "本期课程档案"],
    references: ["上一期的课程表", "同学分享的安排", "课程预告页", "最初写的学习草稿"],
    fields: ["课程名称", "所在阶段", "学习目标", "本期进度", "计划日期", "最新备注"],
    traps: [
      "不同班次的课程名称相同",
      "旧安排沿用了相同的章节名",
      "同学的进度和我的进度不同",
      "上期课程的时间表仍然可见",
    ],
    actions: ["替我提交作业", "取消其他学习安排", "付费报名", "将个人进度发给同学"],
  },
};
export function followThrough(
  domain: Domain,
  rng: Rng,
  initial: string,
  size: { min: number; max: number },
) {
  const target = rng.int(size.min, size.max);
  if (initial.length > size.max) throw Error("Oversized opening: " + domain + " " + initial.length);
  if (initial.length >= size.min && initial.length >= target) return initial;
  const c = contexts[domain];
  const source = rng.pick(c.originals),
    note = rng.pick(c.references),
    trap = rng.pick(c.traps);
  const [a, b, f, g] = rng.shuffle([...c.fields]);
  const place = rng.pick([
    "按月归档的文件夹",
    "本周的核对清单",
    "个人工作台",
    "单独的备忘页",
    "按来源整理的索引",
  ]);
  const tag = rng.pick(["蓝色标签", "星标", "浅灰标签", "手写的圆圈", "页边的折角"]);
  const time = rng.pick([
    "周一早上",
    "午休时",
    "周五晚上",
    "上次整理资料时",
    "今天核对清单时",
    "月底整理文件时",
  ]);
  const format = rng.pick([
    "一张简短的对照表",
    "一段便于转述的文字",
    "一份只含变动项的清单",
    "一份按时间排好的摘要",
  ]);
  const clauses = [
    "依据是" + source,
    "复查时先看" + a,
    "还要核实" + b + "的具体内容",
    "我把原文放在" + place,
    tag + "只表示我看过",
    "同一目录里还有其他人的" + a + "，要分开看",
    "我最关心的是" + f,
    "如果需要比对，可以调出" + note,
    "容易混淆的地方是" + trap,
    "我" + time + "留过一份手写备注，只用来找当时讨论的背景",
    "这次只整理和当前条目有关的内容，其他人的同类信息另存",
    "两个来源有分歧时，标出原话和提出时间，等当事人确认后再下结论",
    "如果" + g + "出现新的说法，先把它作为待核实事项保留下来",
    "复盘时要同时看事情发生的日期和我收到消息的日期",
    "我把" + note + "和当时核实的" + source + "一起存了，便于解释之前的判断",
    "如果之后有人补充以前的变动，把生效时间补到原来的时间线上",
    "遇到信息缺失时可以先说明还缺什么，保留空白也方便我自己补充",
    "在我明确同意之前，不要" + rng.pick(c.actions),
    "已经核对过的内容不用反复提醒，有实际变化时再告诉我",
    "只要旧条目还在被其他计划引用，就保留原来的关联和当时的依据",
    "在" + place + "里，已经确认的" + f + "写在正文，旁边是当时讨论的备选方案",
    "整理好以后我想看到" + format + "，最好把需要我决定的部分放在前面",
    "如果我之后从另一台设备接着处理，打开清单时希望先看到最后核对过的地方",
    "如果只找到" + note + "，先确认" + a + "和" + g + "是否与这次记录相符",
    "下次整理" + place + "时，可从" + source + "中标有" + tag + "的地方接着看",
  ];
  // Choose complete sentences. Keep dependent sentences in chronological
  // order, even when a short record only needs a few details.
  const order = rng.shuffle(clauses.map((_, i) => i));
  let used = initial.length;
  const chosen: number[] = [];
  for (const i of order) {
    if (used >= target) break;
    if (used + clauses[i].length + 1 > size.max) continue;
    chosen.push(i);
    used += clauses[i].length + 1;
  }
  if (used < size.min) throw Error("Insufficient distinct context for " + domain);
  return [initial, ...chosen.sort((x, y) => x - y).map((i) => clauses[i])].join("；");
}
