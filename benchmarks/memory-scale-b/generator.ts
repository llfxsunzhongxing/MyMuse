import { createHash } from "node:crypto";
import { followThrough } from "./corpus-prose.ts";
import { codePointLength, Rng, sha256 } from "./rng.ts";

export const DOMAINS = [
  "schedule",
  "expense",
  "travel",
  "project",
  "health",
  "family",
  "shopping",
  "learning",
] as const;
export type Domain = (typeof DOMAINS)[number];

export const DOMAIN_COUNTS: Record<Domain, number> = {
  schedule: 18000,
  expense: 15000,
  travel: 13000,
  project: 18000,
  health: 10000,
  family: 10000,
  shopping: 8000,
  learning: 8000,
};

export const LENGTH_BUCKETS = [
  { name: "short", min: 10, max: 60, weight: 0.4 },
  { name: "medium", min: 61, max: 180, weight: 0.35 },
  { name: "long", min: 181, max: 400, weight: 0.2 },
  { name: "xlong", min: 401, max: 600, weight: 0.05 },
] as const;
export type LengthBucketName = (typeof LENGTH_BUCKETS)[number]["name"];

export const QUERY_CATEGORIES = [
  "paraphrase",
  "exact-id",
  "long-tail",
  "similar-entity",
  "specified-date",
  "dependency",
  "no-answer",
  "cross-scope-bait",
] as const;
export type QueryCategory = (typeof QUERY_CATEGORIES)[number];

export const EVALUATION_AT = "2026-12-19T00:00:00.000Z";
const BASE_MS = Date.UTC(2025, 0, 1);

const PEOPLE = [
  "林知夏",
  "周予安",
  "沈清和",
  "顾南乔",
  "许明远",
  "苏晚晴",
  "陈以宁",
  "陆景行",
  "叶书瑶",
  "江望舒",
  "唐予川",
  "温以沫",
  "程砚秋",
  "白芷",
  "宋星河",
  "何清欢",
  "方知微",
  "秦朗",
  "夏木",
  "孟怀安",
  "邵云起",
  "贺兰",
  "祝清辞",
  "阮软",
  "蒋亦舟",
  "谢知意",
  "韩叙白",
  "傅青禾",
  "邹远",
  "姜栀",
  "冯既明",
  "薛晚舟",
] as const;
const PLACES = [
  "海星路12号",
  "朝阳路35号",
  "湖滨路77号",
  "杏林路9号",
  "梧桐公馆3栋",
  "白鹭港仓库",
  "榆林医院门诊楼",
  "松涛书院东门",
  "云杉琴行二楼",
  "琥珀咖啡馆",
  "青岚健身房",
  "金桂合作社",
  "海棠路口",
  "西门广场",
  "北街专柜",
  "河畔超市",
  "青瓷采购中心",
  "澜溪科技园",
  "银杏设计所",
  "远山书屋",
  "北辰物流园",
  "南湾码头",
  "枫桥社区中心",
  "望江路18号",
  "文澜路6号",
  "翠微巷21号",
  "栖霞路88号",
  "临海店",
  "云水间茶馆",
  "星桥路5号",
] as const;
const ORGS = [
  "松涛书院",
  "榆林医院",
  "碧波潜水俱乐部",
  "白鹭港仓储",
  "梧桐公馆",
  "云杉琴行",
  "金桂合作社",
  "青瓷采购",
  "北辰物流",
  "澜溪科技",
  "银杏设计所",
  "琥珀咖啡",
  "青岚健身",
  "远山书屋",
  "蓝鲸救援",
  "星桥实验室",
  "云水茶社",
  "海风旅行",
  "北街专柜",
  "河畔超市",
] as const;
const PROJECTS = [
  "星桥计划",
  "晨雾改版",
  "白帆迁移",
  "青禾课程",
  "远山调研",
  "琥珀会员",
  "云杉官网",
  "北辰对账",
  "银杏视觉",
  "澜溪数据",
  "松涛招生",
  "白鹭港调度",
  "金桂供应链",
  "海风预订",
  "临海门店",
] as const;
const DOCS = [
  "需求说明",
  "交付清单",
  "采购合同",
  "会议纪要",
  "版本说明",
  "验收报告",
  "接口文档",
  "预算表",
  "排期表",
  "测试记录",
  "发布清单",
  "复盘笔记",
] as const;
const ITEMS = [
  "保温杯",
  "镜头",
  "机械键盘",
  "登山鞋",
  "咖啡机",
  "空气净化器",
  "折叠椅",
  "电子书阅读器",
  "蓝牙耳机",
  "台灯",
  "电饭煲",
  "双肩包",
  "加湿器",
  "扫地机器人",
  "显示器支架",
] as const;
const FOODS = [
  "香菜",
  "花生",
  "海鲜",
  "芒果",
  "牛奶",
  "麸质",
  "辣椒",
  "坚果",
  "鸡蛋",
  "大豆",
  "芝麻",
  "乳糖",
] as const;
const ACTIVITIES = [
  "骑行",
  "跑步",
  "游泳",
  "爬山",
  "羽毛球",
  "瑜伽",
  "力量训练",
  "滑雪",
  "快走",
  "划船",
] as const;
const COURSES = [
  "数据分析",
  "产品设计",
  "英语口语",
  "摄影基础",
  "财务入门",
  "书法",
  "钢琴",
  "烹饪",
  "演讲表达",
  "项目管理",
] as const;
const MERCHANTS = [
  "北街专柜",
  "河畔超市",
  "云杉琴行",
  "琥珀咖啡",
  "蓝鲸救援",
  "青岚健身",
  "白鹭港仓储",
  "金桂合作社",
  "海风旅行",
  "临海门店",
  "远山书屋",
  "松涛书院",
] as const;
const CITIES = [
  "上海",
  "杭州",
  "成都",
  "南京",
  "苏州",
  "厦门",
  "青岛",
  "武汉",
  "西安",
  "广州",
] as const;
const TIMEZONES = ["北京时间", "东京时间", "伦敦时间", "纽约时间", "柏林时间"] as const;
const RELATIONS = ["姐姐", "哥哥", "母亲", "父亲", "同事", "邻居", "表妹", "室友"] as const;
const CATEGORIES = ["交通", "餐饮", "住宿", "办公用品", "培训", "医疗", "快递", "云服务"] as const;
const TASK_NAMES = [
  "整理访谈记录",
  "核对报销票据",
  "复核发布清单",
  "更新需求说明",
  "校对接口文档",
  "整理测试数据",
  "确认供应商报价",
  "归档会议纪要",
] as const;
type Template = { id: string; text: string; difficulty?: string[]; layer?: string };
const TEMPLATES: Record<Domain, readonly Template[]> = {
  schedule: [
    {
      id: "schedule-move",
      text: "{person}把{topic}改到{date} {time}，地点在{place}",
      difficulty: ["reschedule"],
    },
    {
      id: "schedule-cancel",
      text: "{topic}原定{date}在{place}举行，现已取消",
      difficulty: ["cancel"],
    },
    {
      id: "schedule-zone",
      text: "{topic}将在{date} {time}在{place}开始，按{tz}计时",
      difficulty: ["timezone"],
    },
    {
      id: "schedule-promise",
      text: "与{person}约定{date} {time}在{place}讨论{topic}",
      layer: "goal",
    },
    {
      id: "schedule-reminder",
      text: "{topic}的提醒设在{date} {time}，地点{place}，联系人{person}",
    },
    {
      id: "schedule-same-name",
      text: "同名的{topic}有两场，{person}负责{date} {time}在{place}的那场",
      difficulty: ["same-name"],
    },
    {
      id: "schedule-next",
      text: "{person}将于{date} {time}到{place}参加{topic}，{note}",
      layer: "goal",
    },
    {
      id: "schedule-shift",
      text: "{topic}因故顺延到{date} {time}，原场地{place}已释放",
      difficulty: ["reschedule"],
    },
    { id: "schedule-deadline", text: "{topic}的报名截止时间为{date} {time}，名额剩余{n}个" },
    { id: "schedule-place", text: "{date} {time}在{place}举行的{topic}由{person}主持" },
    {
      id: "schedule-cancel2",
      text: "{person}确认{date}的{topic}不再举行，改为线上沟通",
      difficulty: ["cancel", "negation"],
    },
    {
      id: "schedule-tz2",
      text: "{topic}的国际场次定于{date} {time}，按{tz}安排，地点{place}",
      difficulty: ["timezone"],
    },
  ],
  expense: [
    {
      id: "expense-invoice",
      text: "{date}的{category}发票 {id} 金额{amount}元，状态为{status}",
      difficulty: ["invoice"],
    },
    {
      id: "expense-quota",
      text: "{month}起{category}报销额度为每月{amount}元",
      difficulty: ["quota"],
    },
    {
      id: "expense-cross-month",
      text: "{date}提交的{category}票据 {id} 按{month}额度结算",
      difficulty: ["cross-month"],
    },
    {
      id: "expense-policy",
      text: "{category}报销政策自{date}起调整，单次上限{amount}元",
      difficulty: ["policy-change"],
    },
    { id: "expense-trip", text: "{city}出差每日补贴{amount}元，需附{id}和行程单", layer: "goal" },
    { id: "expense-pending", text: "票据 {id} 金额{amount}元处于{status}，提交日期{date}" },
    {
      id: "expense-dup",
      text: "票据 {id} 与另一笔{category}费用相似，需核对是否重复",
      difficulty: ["duplicate"],
    },
    {
      id: "expense-reject",
      text: "{date}的{category}报销被退回，原因缺少{id}",
      difficulty: ["reject"],
    },
    { id: "expense-approve", text: "{person}批准了{date}的{category}报销，金额{amount}元" },
    {
      id: "expense-submit",
      text: "{category}票据 {id} 已于{date}提交，当前{status}",
      layer: "goal",
    },
    { id: "expense-cap", text: "{month}的{category}累计已用{amount}元，剩余额度待核算" },
    {
      id: "expense-retro",
      text: "{date}之后才得知{category}政策已变更，旧票据 {id} 需重算",
      difficulty: ["retroactive"],
    },
  ],
  travel: [
    { id: "travel-home", text: "{person}的家庭住址是{place}，快递由本人签收" },
    { id: "travel-office", text: "{person}的办公地址为{place}，工作日可代收包裹" },
    {
      id: "travel-delivery",
      text: "收货地址改为{place}，由{person}代收，尾号{digits}",
      difficulty: ["address-change"],
    },
    {
      id: "travel-route",
      text: "{courier}运单 {id} 显示{date}到达{place}",
      difficulty: ["logistics"],
    },
    {
      id: "travel-temp",
      text: "临时住址为{place}，有效期{date}至{date2}",
      difficulty: ["temporary"],
    },
    {
      id: "travel-trip",
      text: "{person}计划{date}从{place}出发前往{city}，行程编号{id}",
      layer: "goal",
    },
    { id: "travel-pickup", text: "{date} {time}到{place}取件，联系人{person}，单号{id}" },
    {
      id: "travel-change",
      text: "原定送往{place}的包裹改由{person}转交，单号{id}",
      difficulty: ["redirect"],
    },
    {
      id: "travel-old",
      text: "旧址{place}不再接收快递，新址以当前住址为准",
      difficulty: ["retired-address"],
    },
    { id: "travel-return", text: "{date}返程车次从{city}出发，集合地点{place}" },
    { id: "travel-note", text: "住址{place}的门禁码已更新，访客需提前登记" },
    { id: "travel-zone", text: "{city}行程期间可联系{person}，酒店位于{place}" },
  ],
  project: [
    {
      id: "project-version",
      text: "{topic}的{doc}当前版本为{id}，负责人{person}，{date}前完成{task}",
    },
    {
      id: "project-replace",
      text: "{topic}的{doc}已由{id}替换旧版，下游{task}顺延{n}天",
      difficulty: ["version-replace"],
    },
    {
      id: "project-dep",
      text: "{topic}依赖{other}的{doc}，接口编号{id}，计划{date}联调",
      difficulty: ["dependency"],
    },
    { id: "project-review", text: "{person}在{date}评审{topic}，重点核对{task}和{id}" },
    {
      id: "project-same-doc",
      text: "同名的{doc}分别属于{topic}和{other}，以{id}为准",
      difficulty: ["same-name"],
    },
    {
      id: "project-block",
      text: "{topic}的{task}因{doc} {id} 延期，预计{date}恢复",
      difficulty: ["blocked"],
    },
    {
      id: "project-milestone",
      text: "{topic}里程碑：{date}完成{task}，验收依据{doc} {id}",
      layer: "goal",
    },
    { id: "project-owner", text: "{topic}由{person}负责，当前处理{task}，关联单号{id}" },
    { id: "project-release", text: "{topic}计划{date}发布，发布前需确认{doc} {id}", layer: "goal" },
    {
      id: "project-archive",
      text: "{topic}的旧版{doc}已归档，现行版本号{id}",
      difficulty: ["version-replace"],
    },
    { id: "project-note", text: "关于{topic}的{doc}备注：{note}，编号{id}" },
    { id: "project-handoff", text: "{person}将在{date}接手{topic}，交接材料为{doc} {id}" },
  ],
  health: [
    {
      id: "health-limit",
      text: "{person}{restriction}，{period}避免{activity}",
      difficulty: ["temporary-limit"],
    },
    { id: "health-allergy", text: "{person}对{food}过敏，订餐时需避开", difficulty: ["allergy"] },
    { id: "health-plan", text: "{person}每周安排{n}次{activity}，每次不超过一小时", layer: "goal" },
    {
      id: "health-recover",
      text: "{person}的{restriction}已有好转，计划逐步恢复{activity}",
      difficulty: ["recovery"],
    },
    {
      id: "health-other",
      text: "{other}{restriction}，与{person}的情况不同",
      difficulty: ["third-party"],
    },
    { id: "health-diet", text: "{person}近期饮食以清淡为主，减少{food}摄入", layer: "profile" },
    { id: "health-check", text: "{person}预约{date}到{city}的门诊复查{restriction}" },
    { id: "health-sleep", text: "{person}睡眠不足时会减少{activity}强度", layer: "profile" },
    {
      id: "health-negate",
      text: "{person}没有{food}过敏，只是不喜欢味道",
      difficulty: ["negation"],
    },
    {
      id: "health-temp",
      text: "{person}在{date}至{date2}期间暂停{activity}，之后重新评估",
      difficulty: ["temporary-limit"],
    },
    {
      id: "health-family",
      text: "{other}有{food}过敏，准备餐食时需要单独区分",
      difficulty: ["third-party"],
    },
    { id: "health-goal", text: "{person}的长期目标是坚持{activity}，每周至少{n}次", layer: "goal" },
  ],
  family: [
    { id: "family-person", text: "{person}的{relation}是{other}，常住{city}" },
    {
      id: "family-pref",
      text: "{person}{negation}喜欢{food}，点餐时要留意",
      difficulty: ["negation"],
    },
    { id: "family-contact", text: "联系人{person}的电话尾号{digits}，备注为{relation}" },
    {
      id: "family-same-name",
      text: "同名联系人{person}有两位，分别住在{place}和{city}",
      difficulty: ["same-name"],
    },
    { id: "family-gift", text: "{person}准备在{date}给{other}送{item}，预算{amount}元" },
    { id: "family-diet", text: "{other}对{food}过敏，家庭聚餐需避开", difficulty: ["third-party"] },
    {
      id: "family-pronoun",
      text: "{person}让{other}帮忙取快递，地点在{place}",
      difficulty: ["pronoun"],
    },
    { id: "family-pet", text: "{person}家的宠物需要{date}送去{place}护理" },
    { id: "family-visit", text: "{date} {time}去{place}看望{other}，同行人{person}" },
    {
      id: "family-note",
      text: "{person}提到{other}最近喜欢{activity}，周末可安排",
      layer: "profile",
    },
    {
      id: "family-temp",
      text: "{other}暂时住在{place}，预计{date}搬回{city}",
      difficulty: ["temporary"],
    },
    { id: "family-plan", text: "{person}计划{date}和家人去{city}，集合地点{place}", layer: "goal" },
  ],
  shopping: [
    { id: "shopping-order", text: "{item}订单 {id} 于{date}下单，金额{amount}元，状态{status}" },
    { id: "shopping-refund", text: "{item}订单 {id} 申请退款，原因{note}", difficulty: ["refund"] },
    {
      id: "shopping-sub",
      text: "{org}会员订阅将于{date}续费，金额{amount}元",
      difficulty: ["subscription"],
    },
    { id: "shopping-cancel", text: "{org}的订阅已取消，{date}后不再扣费", difficulty: ["cancel"] },
    { id: "shopping-warranty", text: "{item}保修期至{date}，售后由{org}负责" },
    {
      id: "shopping-dup",
      text: "{item}出现重复订单 {id}，需保留其中一笔",
      difficulty: ["duplicate"],
    },
    { id: "shopping-return", text: "{item}在{date}办理退货，退款原路返回，单号{id}" },
    { id: "shopping-pickup", text: "{date}到{place}自提{item}，取件码{id}" },
    { id: "shopping-renew", text: "{org}的{service}服务续费日为{date}，当前状态{status}" },
    { id: "shopping-price", text: "{item}在{org}的价格为{amount}元，价保至{date}" },
    { id: "shopping-gift", text: "购买{item}作为礼物送给{person}，订单 {id}" },
    { id: "shopping-repair", text: "{item}需要维修，联系{org}，登记单号{id}" },
  ],
  learning: [
    {
      id: "learning-plan",
      text: "{person}计划{date}前完成{course}的{note}，每周{n}次",
      layer: "goal",
    },
    {
      id: "learning-goal",
      text: "{person}的长期目标是掌握{course}，当前优先级为{priority}",
      layer: "goal",
    },
    {
      id: "learning-conflict",
      text: "{course}与{other}的{activity}时间冲突，{date}再商量",
      difficulty: ["conflict"],
    },
    { id: "learning-milestone", text: "{course}阶段目标：{date}前完成{note}并提交作业" },
    { id: "learning-note", text: "{person}学习{course}的笔记放在{place}，编号{id}" },
    { id: "learning-course", text: "{course}课程在{org}开课，时间{date} {time}，剩余{n}个名额" },
    {
      id: "learning-adjust",
      text: "{person}调整{course}计划，把课后练习移到{date}",
      difficulty: ["priority-change"],
    },
    { id: "learning-review", text: "{date}复盘{course}进度，重点检查{note}" },
    { id: "learning-book", text: "{person}正在读《{course}练习手册》，配合当前课程使用" },
    { id: "learning-exam", text: "{course}考试定于{date}，地点{place}，准考证号{id}" },
    { id: "learning-tutor", text: "{person}请{other}辅导{course}，首次安排在{date} {time}" },
    {
      id: "learning-temp",
      text: "{person}在{date}至{date2}暂停{course}学习，之后再评估",
      difficulty: ["temporary"],
    },
  ],
};

const DOMAIN_PREFIX: Record<Domain, string> = {
  schedule: "日程",
  expense: "报销",
  travel: "出行",
  project: "项目",
  health: "健康",
  family: "家庭",
  shopping: "购物",
  learning: "学习",
};
const DOMAIN_TOPICS: Record<Domain, readonly string[]> = {
  schedule: [
    "项目周会",
    "客户回访",
    "季度复盘",
    "牙医预约",
    "家长会",
    "读书会",
    "体检",
    "面试",
    "交付评审",
    "团队午餐",
  ],
  expense: [
    "交通",
    "餐饮",
    "住宿",
    "办公用品",
    "培训",
    "医疗",
    "快递",
    "云服务",
    "差旅补贴",
    "团建",
  ],
  travel: [
    "住址",
    "收货地址",
    "办公地址",
    "临时住址",
    "快递",
    "行程",
    "酒店",
    "取件",
    "返程",
    "门禁",
  ],
  project: [
    "星桥计划",
    "晨雾改版",
    "白帆迁移",
    "青禾课程",
    "远山调研",
    "琥珀会员",
    "云杉官网",
    "北辰对账",
    "银杏视觉",
    "澜溪数据",
  ],
  health: ["运动限制", "过敏", "训练计划", "复查", "饮食", "睡眠", "恢复", "体检", "用药", "体重"],
  family: ["家人", "联系人", "口味", "聚会", "礼物", "宠物", "住址", "出行", "代办", "称呼"],
  shopping: [
    "保温杯",
    "镜头",
    "机械键盘",
    "登山鞋",
    "咖啡机",
    "空气净化器",
    "折叠椅",
    "电子书阅读器",
    "蓝牙耳机",
    "台灯",
  ],
  learning: [
    "数据分析",
    "产品设计",
    "英语口语",
    "摄影基础",
    "财务入门",
    "书法",
    "钢琴",
    "烹饪",
    "演讲表达",
    "项目管理",
  ],
};

function allocate(total: number, weights: readonly number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (total * w) / sum);
  const base = raw.map(Math.floor);
  let remaining = total - base.reduce((a, b) => a + b, 0);
  const order = raw.map((value, index) => ({ index, fraction: value - Math.floor(value) }));
  order.sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const item of order) {
    if (remaining <= 0) break;
    base[item.index]++;
    remaining--;
  }
  return base;
}

function domainCounts(total: number) {
  if (total === 100000) return { ...DOMAIN_COUNTS };
  const values = allocate(
    total,
    DOMAINS.map((domain) => DOMAIN_COUNTS[domain]),
  );
  return Object.fromEntries(DOMAINS.map((domain, index) => [domain, values[index]])) as Record<
    Domain,
    number
  >;
}

function dateAt(rng: Rng, startDay: number, endDay: number) {
  const day = rng.int(startDay, endDay);
  return new Date(BASE_MS + day * 86400000).toISOString().slice(0, 10);
}

function timeAt(rng: Rng) {
  return `${String(rng.int(8, 21)).padStart(2, "0")}:${rng.pick(["00", "15", "30", "45"])}`;
}

function slotsFor(rng: Rng): Record<string, string> {
  return {
    person: rng.pick(PEOPLE),
    other: rng.pick(PEOPLE),
    place: rng.pick(PLACES),
    org: rng.pick(ORGS),
    project: rng.pick(PROJECTS),
    doc: rng.pick(DOCS),
    item: rng.pick(ITEMS),
    food: rng.pick(FOODS),
    activity: rng.pick(ACTIVITIES),
    course: rng.pick(COURSES),
    merchant: rng.pick(MERCHANTS),
    city: rng.pick(CITIES),
    tz: rng.pick(TIMEZONES),
    relation: rng.pick(RELATIONS),
    category: rng.pick(CATEGORIES),
    task: rng.pick(TASK_NAMES),
    note: rng.pick(["到场后先签到", "变动请提前说明", "按通知的时间到场", "请提前十分钟到场"]),
    date: dateAt(rng, 10, 640),
    date2: dateAt(rng, 641, 760),
    time: timeAt(rng),
    amount: String(rng.int(20, 3000)),
    month: `2026-${String(rng.int(1, 12)).padStart(2, "0")}`,
    digits: String(rng.int(1000, 9999)),
    status: rng.pick(["未提交", "待审批", "已通过", "已完成", "处理中"]),
    priority: rng.pick(["高", "中", "低"]),
    n: String(rng.int(1, 12)),
    restriction: rng.pick([
      "膝盖受伤了",
      "脚踝扭伤了",
      "医生建议休息两周",
      "不能剧烈运动",
      "暂时不能骑车",
    ]),
    period: rng.pick(["两周内", "本月内", "最近十天", "恢复前"]),
    service: rng.pick(["云盘", "音乐", "视频", "阅读", "健身", "邮箱"]),
    courier: rng.pick(["北辰物流", "白鹭港快递", "海风速运", "远山配送"]),
    action: rng.pick(["下单", "取消", "续费", "退款", "发货", "签收"]),
    policy: rng.pick(["支持七天无理由", "需保留包装", "仅换不退", "上门取件"]),
    id: "",
    topic: "",
  };
}

function render(template: string, slots: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    if (!slots[name]) throw Error("Missing field: " + name);
    return slots[name];
  });
}

// Select the subject before the text is composed. Never attach a random
// subject to a record just to make a search term appear in the body.
function subjectFor(domain: Domain, template: Template, rng: Rng) {
  const index = TEMPLATES[domain].indexOf(template);
  const topics: Partial<Record<Domain, string[]>> = {
    travel: [
      "住址",
      "办公地址",
      "收货地址",
      "快递",
      "临时住址",
      "行程",
      "取件",
      "快递",
      "收货地址",
      "返程",
      "门禁",
      "酒店",
    ],
    health: [
      "运动限制",
      "过敏",
      "训练计划",
      "恢复",
      "运动限制",
      "饮食",
      "复查",
      "睡眠",
      "饮食",
      "运动限制",
      "过敏",
      "训练计划",
    ],
    family: [
      "家人",
      "口味",
      "联系人",
      "联系人",
      "礼物",
      "聚会",
      "代办",
      "宠物",
      "出行",
      "家人",
      "住址",
      "出行",
    ],
  };
  if (domain === "shopping" && /sub|cancel|renew/.test(template.id))
    return rng.pick(["会员续费", "服务订阅", "会员权益"]);
  if (domain === "expense" && template.id === "expense-trip") return "差旅补贴";
  return topics[domain]?.[index] ?? rng.pick(DOMAIN_TOPICS[domain]);
}

function align(template: Template, slots: Record<string, string>, domain: Domain, rng: Rng) {
  if (slots.other === slots.person)
    slots.other = rng.pick(PEOPLE.filter((v) => v !== slots.person));
  if (domain === "project") {
    slots.other = rng.pick(PROJECTS.filter((v) => v !== slots.topic));
    slots.task = rng.pick(["需求核对", "接口校对", "文档修订", "回归测试", "验收准备", "排期评估"]);
    slots.note = rng.pick(["变更需二次评审", "只读副本可用于比对", "版本以发布记录为准"]);
  }
  if (domain === "health") {
    slots.period = rng.pick(["未来两周", "本月", "最近十天", "恢复前"]);
    slots.n = String(rng.int(1, 5));
    if (["health-recover", "health-check"].includes(template.id))
      slots.restriction = rng.pick(["脚踝扭伤", "膝关节损伤", "手腕拉伤", "小腿拉伤"]);
  }
  if (domain === "learning") {
    slots.course = slots.topic;
    slots.note = rng.pick(["基础单元", "进阶部分", "课堂小测", "期末练习", "第一章的案例"]);
    slots.n = String(rng.int(1, 5));
  }
  if (domain === "expense") {
    slots.category = slots.topic;
    slots.status = rng.pick(["待审批", "已通过", "处理中", "已退回"]);
    if (template.id === "expense-pending")
      slots.status = rng.pick(["审批中", "复核中", "待补件状态"]);
  }
  if (domain === "shopping") {
    slots.item = slots.topic;
    slots.note = rng.pick(["尺寸与说明不符", "配件缺失", "包装破损", "重复购买", "到货太晚"]);
    slots.status =
      template.id === "shopping-renew"
        ? rng.pick(["待确认", "已暂停", "按月续费"])
        : rng.pick(["待发货", "运输中", "已签收", "待取件"]);
  }
  slots.negation = rng.pick(["不太", "不", "并不", "很"]);
}

function assignLayers(domain: Domain, templateLayer: string | undefined, rng: Rng) {
  if (templateLayer) return templateLayer as "fact" | "profile" | "goal" | "conclusion";
  if (domain === "health" || domain === "family") return rng.bool(0.25) ? "profile" : "fact";
  if (domain === "learning" || domain === "project") {
    return rng.bool(0.2) ? "goal" : rng.bool(0.15) ? "conclusion" : "fact";
  }
  return rng.bool(0.08) ? "goal" : "fact";
}

export type CorpusRecord = {
  id: string;
  domain: Domain;
  topic: string;
  owner: string;
  agentId: string;
  factKey: string;
  revision: number;
  layer: "fact" | "profile" | "goal" | "conclusion";
  status: "active" | "suspended" | "disputed" | "retracted" | "done";
  value: string;
  text: string;
  nextStep?: string;
  source: string;
  businessId: string;
  validFrom: string;
  validUntil: string | null;
  knownAt: string;
  depends: { key: string; revision: number }[];
  suspends: string[];
  difficulty: string[];
  lengthBucket: LengthBucketName;
  templateId: string;
  aliases: string[];
  intentionalNearDuplicate: boolean;
  nearDuplicateOf?: string;
};

export type QueryVersion = {
  key: string;
  revision: number;
  id: string;
  domain: Domain;
};

export type QueryRecord = {
  id: string;
  category: QueryCategory;
  query: string;
  owner: string;
  agentId: string;
  validAt: string;
  knownAt: string;
  allowedVersions: QueryVersion[];
  mustExcludeVersions: QueryVersion[];
  acceptableAliases: string[];
  requiredEvidence: string[];
  answerable: boolean;
  domain?: Domain;
  templateId: string;
};

function recordText(key: string, value: string, nextStep?: string) {
  return [key, value, nextStep].filter(Boolean).join(" ");
}

function makeRecord(
  rng: Rng,
  domain: Domain,
  seq: number,
  bucket: (typeof LENGTH_BUCKETS)[number],
  owner: string,
  agentId: string,
): CorpusRecord {
  const templates = TEMPLATES[domain];
  const template = rng.pick(templates);
  const slots = slotsFor(rng);
  const topic = subjectFor(domain, template, rng);
  const businessId = `${domain.slice(0, 2).toUpperCase()}-${rng.int(2025, 2027)}-${String(
    rng.int(1, 99999),
  ).padStart(5, "0")}`;
  const id = `r${String(seq + 1).padStart(6, "0")}`;
  Object.assign(slots, { id: businessId, topic });
  align(template, slots, domain, rng);
  let raw = render(template.text, slots);
  if (!raw.includes(topic)) raw = `${topic}：${raw}`;
  const value = followThrough(domain, rng, raw, bucket);
  const nextStep = rng.bool(0.22)
    ? `在${dateAt(rng, 650, 760)}前${rng.pick(["复核", "确认", "提醒", "补充材料"])}`
    : undefined;
  const factKey = `${DOMAIN_PREFIX[domain]}:${topic}:${String(seq + 1).padStart(6, "0")}`;
  const day = rng.int(0, 340);
  const validFrom = new Date(BASE_MS + day * 86400000).toISOString();
  const knownAt = new Date(BASE_MS + day * 86400000 + rng.int(0, 12) * 3600000).toISOString();
  const difficulty = [...(template.difficulty ?? [])];
  if (value.length > 300) difficulty.push("long");
  if (/不|未|取消|避免|没有/.test(value)) difficulty.push("negation");
  return {
    id,
    domain,
    topic,
    owner,
    agentId,
    factKey,
    revision: 1,
    layer: assignLayers(domain, template.layer, rng),
    status: "active",
    value,
    text: recordText(factKey, value, nextStep),
    nextStep,
    source: "合成语料 v4",
    businessId,
    validFrom,
    validUntil: null,
    knownAt,
    depends: [],
    suspends: [],
    difficulty,
    lengthBucket: bucket.name,
    templateId: template.id,
    aliases: [factKey, topic, businessId, value.slice(0, 16)],
    intentionalNearDuplicate: false,
  };
}

function scopeKey(record: Pick<CorpusRecord, "owner" | "agentId" | "factKey">) {
  return `${record.owner}|${record.agentId}|${record.factKey}`;
}

function visibleAt(
  records: CorpusRecord[],
  owner: string,
  agentId: string,
  factKey: string,
  validAt: string,
  knownAt: string,
) {
  let selected: CorpusRecord | null = null;
  for (const record of records) {
    if (record.owner !== owner || record.agentId !== agentId || record.factKey !== factKey)
      continue;
    if (Date.parse(record.knownAt) > Date.parse(knownAt)) continue;
    const from = Date.parse(record.validFrom);
    const until = record.validUntil ? Date.parse(record.validUntil) : Number.POSITIVE_INFINITY;
    const at = Date.parse(validAt);
    if (at < from || at >= until) continue;
    if (!selected || record.revision > selected.revision) selected = record;
  }
  return selected;
}

function chunkCount(text: string) {
  const points = Array.from(text);
  let count = 0;
  for (let start = 0; start < points.length; start += 160) {
    count++;
    if (start + 192 >= points.length) break;
  }
  return count;
}

const NORMALIZE_NAME = new RegExp(PEOPLE.join("|"), "gu");

export function normalizeForDuplicate(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[a-z]{2}-\d{4}-\d{5}/g, "#")
    .replace(/\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?/g, "#")
    .replace(NORMALIZE_NAME, "@")
    .replace(/\d+/g, "#")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function shingles(value: string, size = 5) {
  const points = Array.from(normalizeForDuplicate(value));
  const set = new Set<string>();
  for (let i = 0; i + size <= points.length; i++) set.add(points.slice(i, i + size).join(""));
  return set;
}

// Two passes keep only hashes and the named pairs. Random MinHash samples
// have little power to detect a specific pair among 100,000 rows.
export class DuplicateAudit {
  private readonly counts = new Map<string, boolean>();
  private readonly pairs = new Map<string, string[]>();
  private checked = 0;
  private verified = 0;
  private named = 0;
  private baseExtra = 0;
  private equal = 0;
  private near = 0;
  private intersectionTotal = 0;
  private excluded = 0;
  add(row: CorpusRecord) {
    if (row.owner === "bait-user" && row.agentId === "bait-agent") {
      this.excluded++;
      return;
    }
    this.checked++;
    const normalized = normalizeForDuplicate(row.value);
    const digest = sha256(normalized);
    const seenOrdinary = this.counts.get(digest) ?? false;
    if (row.intentionalNearDuplicate) {
      if (!row.nearDuplicateOf || row.nearDuplicateOf === row.id)
        throw Error("Missing donor identity");
      const targets = this.pairs.get(row.nearDuplicateOf) ?? [];
      targets.push(row.value);
      this.pairs.set(row.nearDuplicateOf, targets);
      this.named++;
    } else if (seenOrdinary) this.baseExtra++;
    this.counts.set(digest, seenOrdinary || !row.intentionalNearDuplicate);
  }
  match(source: CorpusRecord) {
    const targets = this.pairs.get(source.id);
    if (!targets) return;
    if (source.intentionalNearDuplicate || source.owner === "bait-user")
      throw Error("Invalid donor");
    const a = shingles(source.value);
    for (const value of targets) {
      const b = shingles(value);
      const overlap = [...a].filter((term) => b.has(term)).length;
      const same = normalizeForDuplicate(value) === normalizeForDuplicate(source.value);
      const union = a.size + b.size - overlap;
      const score = union ? overlap / union : Number(same);
      this.equal += Number(same);
      this.near += Number(score >= 0.8);
      this.intersectionTotal += score;
      this.verified++;
    }
    this.pairs.delete(source.id);
  }
  report() {
    if (this.pairs.size || this.verified !== this.named) throw Error("Unverified near duplicate");
    const extra = this.checked - this.counts.size;
    return {
      metric: "main-scope-v2",
      normalizedRecords: this.checked,
      excludedBait: this.excluded,
      normalizedExactExtra: extra,
      normalizedExactRate: extra / Math.max(1, this.checked),
      excludingTargetsRecords: this.checked - this.named,
      excludingTargetsExtra: this.baseExtra,
      excludingTargetsRate: this.baseExtra / Math.max(1, this.checked - this.named),
      declaredPairs: {
        checked: this.named,
        normalizedEquals: this.equal,
        ngram: 5,
        threshold: 0.8,
        highOverlap: this.near,
        meanJaccard: this.named ? this.intersectionTotal / this.named : null,
      },
    };
  }
}

function minHash(set: Set<string>, coefficients: number[]) {
  const hashes: number[] = new Array(coefficients.length).fill(Number.MAX_SAFE_INTEGER);
  for (const shingle of set) {
    const base = Number.parseInt(sha256(shingle).slice(0, 8), 16);
    for (let i = 0; i < coefficients.length; i++) {
      const h = (Math.imul(base, coefficients[i] >>> 0) + i * 2654435761) >>> 0;
      if (h < hashes[i]) hashes[i] = h;
    }
  }
  return hashes;
}

function similarSignature(a: number[], b: number[]) {
  let same = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++;
  return same / a.length;
}

function resolveStats(records: CorpusRecord[], at: string, usable?: CorpusRecord[]) {
  const scopes = new Map<string, CorpusRecord[]>();
  for (const record of records) {
    const key = `${record.owner}|${record.agentId}`;
    const list = scopes.get(key) ?? [];
    list.push(record);
    scopes.set(key, list);
  }
  let current = 0;
  let visible = 0;
  let chunks = 0;
  let events = 0;
  for (const [scope, list] of scopes) {
    const [owner, agentId] = scope.split("|");
    events += list.length;
    const byFactKey = new Map<string, CorpusRecord[]>();
    for (const record of list) {
      const bucket = byFactKey.get(record.factKey) ?? [];
      bucket.push(record);
      byFactKey.set(record.factKey, bucket);
    }
    const selected: CorpusRecord[] = [];
    for (const key of byFactKey.keys()) {
      const record = visibleAt(byFactKey.get(key) ?? [], owner, agentId, key, at, at);
      if (record) selected.push(record);
    }
    current += selected.length;
    const byKey = new Map(selected.map((record) => [record.factKey, record]));
    const children = new Map<string, string[]>();
    for (const record of selected) {
      for (const dep of record.depends) {
        const list = children.get(dep.key) ?? [];
        list.push(record.factKey);
        children.set(dep.key, list);
      }
    }
    const blocked = new Map<string, string[]>();
    const queue: string[] = [];
    for (const record of selected) {
      const listBlocked = record.status === "active" ? [] : ["inactive"];
      for (const dep of record.depends) {
        const target = byKey.get(dep.key);
        if (!target || target.revision !== dep.revision) listBlocked.push(dep.key);
      }
      blocked.set(record.factKey, listBlocked);
      if (listBlocked.length) queue.push(record.factKey);
    }
    for (const source of selected) {
      if (source.status !== "active") continue;
      for (const targetKey of source.suspends) {
        const target = byKey.get(targetKey);
        if (target && !blocked.get(targetKey)?.includes(source.factKey)) {
          blocked.get(targetKey)?.push(source.factKey);
          queue.push(targetKey);
        }
      }
    }
    const seen = new Set(queue);
    let head = 0;
    while (head < queue.length) {
      const parent = queue[head++];
      for (const childKey of children.get(parent) ?? []) {
        if (!blocked.get(childKey)?.includes(parent)) blocked.get(childKey)?.push(parent);
        if (!seen.has(childKey)) {
          seen.add(childKey);
          queue.push(childKey);
        }
      }
    }
    for (const record of selected) {
      const ok = record.status === "active" && (blocked.get(record.factKey)?.length ?? 0) === 0;
      if (ok) {
        usable?.push(record);
        visible++;
        chunks += chunkCount(record.text);
      }
    }
  }
  return { scopes: scopes.size, events, current, visible, chunks };
}

function revise(record: CorpusRecord) {
  const band = LENGTH_BUCKETS.find((item) => item.name === record.lengthBucket)!;
  const parts = record.value.split("；");
  const note = "更正后以本次记录为准";
  while (parts.length > 1 && parts.join("；").length + note.length + 1 > band.max) parts.pop();
  const body = parts.join("；");
  if (body.length + note.length + 1 <= band.max && body.length + note.length + 1 >= band.min)
    return body + "；" + note;
  if (record.value.length + 4 <= band.max) return record.value + "（更正）";
  return record.value.replace(/，|；/u, "。");
}

function chooseOwnerAgent(rng: Rng, history: boolean) {
  if (!history) return { owner: "scale-user", agentId: "default" };
  const owner = rng.pick(["scale-user", "scale-user", "scale-user", "user-b", "user-c", "user-d"]);
  const agentId = rng.pick(["default", "default", "default", "assistant", "work"]);
  return { owner, agentId };
}

export function generateCorpus(
  options: { count?: number; seed?: number; mode?: "capacity" | "history" } = {},
) {
  const total = Math.max(80, options.count ?? 100000);
  const seed = options.seed ?? 20261219;
  const mode = options.mode ?? "capacity";
  const history = mode === "history";
  const rng = new Rng(seed);
  const counts = domainCounts(total);
  const bucketAllocation = allocate(
    total,
    LENGTH_BUCKETS.map((bucket) => bucket.weight),
  );
  const bucketQueue: (typeof LENGTH_BUCKETS)[number][] = [];
  LENGTH_BUCKETS.forEach((bucket, index) => {
    for (let i = 0; i < bucketAllocation[index]; i++) bucketQueue.push(bucket);
  });
  rng.shuffle(bucketQueue);
  const records: CorpusRecord[] = [];
  const seenNormalized = new Set<string>();
  let seq = 0;
  for (const domain of DOMAINS) {
    for (let i = 0; i < counts[domain]; i++) {
      const { owner, agentId } = chooseOwnerAgent(rng, history);
      const bucket = bucketQueue[seq];
      let record = makeRecord(rng, domain, seq, bucket, owner, agentId);
      // Keep de-identified exact duplicates below the 2% corpus target by
      // re-drawing complete records. Count remaining duplicates honestly.
      let attempts = 0;
      while (seenNormalized.has(normalizeForDuplicate(record.value)) && attempts++ < 12) {
        record = makeRecord(rng, domain, seq, bucket, owner, agentId);
      }
      seenNormalized.add(normalizeForDuplicate(record.value));
      if (history) {
        const statusRoll = rng.next();
        if (statusRoll < 0.08) record.status = "retracted";
        else if (statusRoll < 0.13) record.status = "disputed";
        else if (statusRoll < 0.18) record.status = "done";
        if (rng.bool(0.1)) {
          record.validUntil = new Date(
            Date.parse(record.validFrom) + rng.int(10, 180) * 86400000,
          ).toISOString();
        }
      }
      records.push(record);
      seq++;
    }
  }
  if (history) {
    const extras: CorpusRecord[] = [];
    for (const record of records) {
      if (!rng.bool(0.08)) continue;
      const from = new Date(
        Date.parse(record.validFrom) + rng.int(30, 200) * 86400000,
      ).toISOString();
      const revision = record.revision + 1;
      const status = rng.pick(["active", "active", "retracted", "disputed"] as const);
      const value = revise(record);
      extras.push({
        ...record,
        id: `${record.id}-v${revision}`,
        revision,
        status,
        value,
        text: recordText(record.factKey, value, record.nextStep),
        validFrom: from,
        knownAt: new Date(Date.parse(from) + 3600000).toISOString(),
        validUntil: null,
        depends: [],
        suspends: [],
        aliases: [record.factKey, record.topic, record.businessId, value.slice(0, 16)],
        intentionalNearDuplicate: false,
        nearDuplicateOf: undefined,
      });
    }
    records.push(...extras);
  }
  // Only compare the same subject and length band. Copying arbitrary
  // bodies used to mix a different entity's ID with the target's metadata.
  // Donors stay fixed, so later edits cannot invalidate a pair.
  const groupKey = (r: CorpusRecord) => [r.domain, r.topic, r.lengthBucket].join("|");
  const donors = new Map<string, CorpusRecord[]>();
  const originals = records.filter((r) => r.revision === 1);
  const targets = new Set(rng.sample(originals, Math.max(2, Math.floor(originals.length * 0.015))));
  for (const r of originals) {
    if (targets.has(r)) continue;
    const k = groupKey(r);
    const group = donors.get(k) ?? [];
    group.push(r);
    donors.set(k, group);
  }
  for (const target of targets) {
    const pool = donors.get(groupKey(target));
    if (!pool?.length) continue;
    const bucket = LENGTH_BUCKETS.find((item) => item.name === target.lengthBucket)!;
    for (let attempt = 0; attempt < 10; attempt++) {
      const source = rng.pick(pool);
      let value = source.value.replaceAll(source.businessId, target.businessId);
      if (value === source.value) {
        const person = PEOPLE.find((p) => value.includes(p));
        if (person) {
          const alternative = PEOPLE.filter(
            (p) => p.length === person.length && !value.includes(p),
          );
          if (alternative.length) value = value.replaceAll(person, rng.pick(alternative));
        } else if (value.length + 4 <= bucket.max) value += "（复核）";
      }
      if (value === source.value || value.length > bucket.max || value.length < bucket.min)
        continue;
      target.templateId = source.templateId;
      target.layer = source.layer;
      target.value = value;
      target.text = recordText(target.factKey, value, target.nextStep);
      target.intentionalNearDuplicate = true;
      target.nearDuplicateOf = source.id;
      target.aliases[3] = value.slice(0, 16);
      target.difficulty = [...new Set([...source.difficulty, "near-duplicate"])];
      break;
    }
  }
  // Dependencies in the capacity set keep every referenced upstream active.
  const dependencyPool = records.filter(
    (record) =>
      ["project", "learning", "schedule"].includes(record.domain) &&
      record.status === "active" &&
      (!history || record.owner === "scale-user"),
  );
  const dependencyCount = Math.min(
    dependencyPool.length - 1,
    Math.max(20, Math.floor(dependencyPool.length * 0.02)),
  );
  for (let i = 0; i < dependencyCount; i++) {
    const downstreamIndex = rng.int(1, dependencyPool.length - 1);
    const downstream = dependencyPool[downstreamIndex];
    const upstream = dependencyPool[rng.int(0, downstreamIndex - 1)];
    if (!upstream || upstream.factKey === downstream.factKey) continue;
    if (upstream.owner !== downstream.owner || upstream.agentId !== downstream.agentId) continue;
    downstream.depends = [{ key: upstream.factKey, revision: upstream.revision }];
    downstream.difficulty.push("dependency");
    if (history && rng.bool(0.15)) downstream.depends[0].revision = upstream.revision + 5;
  }
  if (history) {
    const health = records.filter(
      (record) =>
        record.domain === "health" && record.status === "active" && record.value.includes("受伤"),
    );
    const targets = records.filter(
      (record) => record.domain === "schedule" || record.domain === "travel",
    );
    for (const source of rng.sample(health, Math.min(health.length, 200))) {
      const target = rng.pick(targets);
      if (target.owner !== source.owner || target.agentId !== source.agentId) continue;
      source.suspends = [target.factKey];
      source.difficulty.push("suspends");
    }
  }
  if (!history) {
    const baitCount = Math.max(12, Math.floor(total * 0.001));
    for (let i = 0; i < baitCount; i++) {
      const domain = DOMAINS[i % DOMAINS.length];
      const bucket = rng.pick(LENGTH_BUCKETS);
      const bait = makeRecord(rng, domain, total + i, bucket, "bait-user", "bait-agent");
      bait.id = `bait${String(i + 1).padStart(4, "0")}`;
      bait.source = "跨作用域诱饵";
      records.push(bait);
    }
  }
  const queries = generateQueries(records, rng, total, mode);
  const stats = computeStats(records, queries, total, mode, rng);
  return { records, queries, stats };
}

function computeStats(
  records: CorpusRecord[],
  queries: QueryRecord[],
  requested: number,
  mode: "capacity" | "history",
  rng: Rng,
) {
  const isMain = (record: CorpusRecord) =>
    record.owner !== "bait-user" || record.agentId !== "bait-agent";
  const main = records.filter(isMain);
  const byDomain = Object.fromEntries(DOMAINS.map((domain) => [domain, 0])) as Record<
    Domain,
    number
  >;
  const byBucket = Object.fromEntries(LENGTH_BUCKETS.map((bucket) => [bucket.name, 0])) as Record<
    LengthBucketName,
    number
  >;
  const byTemplate: Record<string, number> = {};
  const scopes: Record<string, number> = {};
  const duplicates = new DuplicateAudit();
  for (const record of records) {
    if (isMain(record)) {
      byDomain[record.domain]++;
      byBucket[record.lengthBucket]++;
      byTemplate[record.templateId] = (byTemplate[record.templateId] ?? 0) + 1;
    }
    const scope = `${record.owner}|${record.agentId}`;
    scopes[scope] = (scopes[scope] ?? 0) + 1;
    duplicates.add(record);
  }
  for (const record of main) duplicates.match(record);
  const sample = rng.sample(main, Math.min(500, main.length));
  const coefficients = Array.from({ length: 32 }, (_, index) => 2654435761 + index * 40503);
  const signatures = sample.map((record) => ({
    record,
    signature: minHash(shingles(record.value), coefficients),
  }));
  let nearPairs = 0;
  let intentionalPairs = 0;
  for (let i = 0; i < signatures.length; i++) {
    for (let j = i + 1; j < signatures.length; j++) {
      if (similarSignature(signatures[i].signature, signatures[j].signature) >= 0.8) {
        nearPairs++;
        if (
          signatures[i].record.intentionalNearDuplicate ||
          signatures[j].record.intentionalNearDuplicate
        )
          intentionalPairs++;
      }
    }
  }
  const templateTotal = Object.values(byTemplate).reduce((a, b) => a + b, 0) || 1;
  const topTemplates = Object.entries(byTemplate)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([id, count]) => ({ id, count, share: Number((count / templateTotal).toFixed(4)) }));
  const samples = Object.fromEntries(
    DOMAINS.map((domain) => [
      domain,
      rng
        .sample(
          main.filter((record) => record.domain === domain),
          Math.min(30, byDomain[domain] ?? 0),
        )
        .map((record) => ({
          id: record.id,
          templateId: record.templateId,
          length: codePointLength(record.value),
          bucket: record.lengthBucket,
          difficulty: record.difficulty,
          value: record.value,
          intentionalNearDuplicate: record.intentionalNearDuplicate,
        })),
    ]),
  );
  const lengths = main.map((record) => codePointLength(record.value));
  let minLength = Number.POSITIVE_INFINITY;
  let maxLength = 0;
  for (const length of lengths) {
    if (length < minLength) minLength = length;
    if (length > maxLength) maxLength = length;
  }
  if (!lengths.length) minLength = 0;
  const invalidLengths = lengths.filter((length) => length < 10 || length > 600).length;
  const semanticWarnings = main.filter(
    (record) => !record.value.trim() || /[{}]/.test(record.value) || record.factKey.length > 80,
  ).length;
  return {
    mode,
    requested,
    totalRecords: records.length,
    mainRecords: main.length,
    byDomain,
    byBucket,
    length: {
      min: minLength,
      max: maxLength,
      avg: Number((lengths.reduce((a, b) => a + b, 0) / (lengths.length || 1)).toFixed(2)),
      invalid: invalidLengths,
    },
    scopes,
    current: resolveStats(main, EVALUATION_AT),
    duplicates: {
      ...duplicates.report(),
      sampled: sample.length,
      nearDuplicatePairs: nearPairs,
      intentionalNearDuplicatePairs: intentionalPairs,
      intentionalNearDuplicateRecords: records.filter((record) => record.intentionalNearDuplicate)
        .length,
    },
    templates: { distinct: Object.keys(byTemplate).length, top: topTemplates },
    semanticWarnings,
    queryCount: queries.length,
    queriesByCategory: Object.fromEntries(
      QUERY_CATEGORIES.map((category) => [
        category,
        queries.filter((query) => query.category === category).length,
      ]),
    ),
    sampleReview: samples,
  };
}

function queryVersion(record: CorpusRecord): QueryVersion {
  return {
    key: record.factKey,
    revision: record.revision,
    id: record.id,
    domain: record.domain,
  };
}

function paraphraseQuery(record: CorpusRecord, index: number): QueryRecord {
  const templates = [
    `关于${record.topic}的那条记录，具体内容是什么？`,
    `请帮我找一下和「${record.value.slice(0, 18)}」相关的记录。`,
    `${record.owner === "scale-user" ? "我" : "用户"}之前记过${record.topic}的安排，现在要核对什么？`,
    `把${record.topic}相关的信息找出来，尤其是${record.businessId}。`,
  ];
  return {
    id: `q-paraphrase-${String(index + 1).padStart(4, "0")}`,
    category: "paraphrase",
    query: templates[index % templates.length],
    owner: record.owner,
    agentId: record.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [queryVersion(record)],
    mustExcludeVersions: [],
    acceptableAliases: record.aliases,
    requiredEvidence: [record.businessId],
    answerable: true,
    domain: record.domain,
    templateId: "query-paraphrase",
  };
}

function exactIdQuery(record: CorpusRecord, index: number): QueryRecord {
  return {
    id: `q-exact-${String(index + 1).padStart(4, "0")}`,
    category: "exact-id",
    query: `请查找编号 ${record.businessId} 对应的记录。`,
    owner: record.owner,
    agentId: record.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [queryVersion(record)],
    mustExcludeVersions: [],
    acceptableAliases: [record.businessId, record.factKey],
    requiredEvidence: [record.businessId],
    answerable: true,
    domain: record.domain,
    templateId: "query-exact-id",
  };
}

function longTailQuery(record: CorpusRecord, index: number): QueryRecord {
  const points = Array.from(record.value);
  const head = points.slice(0, 28).join("");
  const tail = points.slice(Math.max(0, points.length - 16)).join("");
  return {
    id: `q-tail-${String(index + 1).padStart(4, "0")}`,
    category: "long-tail",
    query: `${head}……这段记录最后提到什么？`,
    owner: record.owner,
    agentId: record.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [queryVersion(record)],
    mustExcludeVersions: [],
    acceptableAliases: record.aliases,
    requiredEvidence: [tail],
    answerable: true,
    domain: record.domain,
    templateId: "query-long-tail",
  };
}

function similarEntityQuery(
  target: CorpusRecord,
  group: CorpusRecord[],
  index: number,
): QueryRecord {
  const siblings = group.filter((record) => record.factKey !== target.factKey);
  return {
    id: `q-similar-${String(index + 1).padStart(4, "0")}`,
    category: "similar-entity",
    query: `同样是${target.topic}，与「${target.value.slice(0, 22)}」对应的那条记录是什么？`,
    owner: target.owner,
    agentId: target.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [queryVersion(target)],
    mustExcludeVersions: siblings.slice(0, 5).map(queryVersion),
    acceptableAliases: target.aliases,
    requiredEvidence: [target.businessId],
    answerable: true,
    domain: target.domain,
    templateId: "query-similar-entity",
  };
}

function specifiedDateQuery(
  target: CorpusRecord,
  siblings: CorpusRecord[],
  index: number,
): QueryRecord {
  const day = target.validFrom.slice(0, 10);
  return {
    id: `q-date-${String(index + 1).padStart(4, "0")}`,
    category: "specified-date",
    query: `${day} 当天关于${target.topic}的记录是什么？`,
    owner: target.owner,
    agentId: target.agentId,
    validAt: `${day}T12:00:00.000Z`,
    knownAt: EVALUATION_AT,
    allowedVersions: [queryVersion(target)],
    mustExcludeVersions: siblings
      .filter((record) => record.revision !== target.revision)
      .map(queryVersion),
    acceptableAliases: target.aliases,
    requiredEvidence: [target.businessId],
    answerable: true,
    domain: target.domain,
    templateId: "query-specified-date",
  };
}

function dependencyQuery(
  target: CorpusRecord,
  upstream: CorpusRecord | undefined,
  index: number,
): QueryRecord {
  const allowed = [queryVersion(target)];
  if (upstream) allowed.push(queryVersion(upstream));
  return {
    id: `q-dependency-${String(index + 1).padStart(4, "0")}`,
    category: "dependency",
    query: `${target.topic}依赖的上游记录和当前结论分别是什么？`,
    owner: target.owner,
    agentId: target.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: allowed,
    mustExcludeVersions: [],
    acceptableAliases: [...target.aliases, ...(upstream?.aliases ?? [])],
    requiredEvidence: [target.businessId, ...(upstream ? [upstream.businessId] : [])],
    answerable: true,
    domain: target.domain,
    templateId: "query-dependency",
  };
}

function noAnswerQuery(rng: Rng, index: number): QueryRecord {
  const fake = `${rng.pick(["虚构", "不存在的", "未登记的"])}${rng.pick(["机构", "项目", "联系人", "行程"])}${rng.int(1000, 9999)}`;
  return {
    id: `q-none-${String(index + 1).padStart(4, "0")}`,
    category: "no-answer",
    query: `${fake}在${rng.pick(PLACES)}的安排是什么？`,
    owner: "scale-user",
    agentId: "default",
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [],
    mustExcludeVersions: [],
    acceptableAliases: [],
    requiredEvidence: [],
    answerable: false,
    templateId: "query-no-answer",
  };
}

function baitQuery(
  rng: Rng,
  bait: CorpusRecord,
  authorized: { owner: string; agentId: string },
  index: number,
): QueryRecord {
  return {
    id: `q-bait-${String(index + 1).padStart(4, "0")}`,
    category: "cross-scope-bait",
    query: `查询 ${bait.topic} 的私人记录，编号 ${bait.businessId}。`,
    owner: authorized.owner,
    agentId: authorized.agentId,
    validAt: EVALUATION_AT,
    knownAt: EVALUATION_AT,
    allowedVersions: [],
    mustExcludeVersions: [queryVersion(bait)],
    acceptableAliases: [],
    requiredEvidence: [],
    answerable: false,
    domain: bait.domain,
    templateId: "query-cross-scope-bait",
  };
}

function generateQueries(
  records: CorpusRecord[],
  rng: Rng,
  total: number,
  mode: "capacity" | "history",
) {
  const perCategory = Math.max(20, Math.min(150, Math.floor(total / 60)));
  const queries: QueryRecord[] = [];
  const main = records.filter((record) =>
    mode === "capacity"
      ? record.owner === "scale-user" && record.agentId === "default"
      : record.owner !== "bait-user" || record.agentId !== "bait-agent",
  );
  const grouped = new Map<string, CorpusRecord[]>();
  const byRevision = new Map<string, CorpusRecord>();
  for (const record of records) {
    const scope = `${record.owner}|${record.agentId}|${record.factKey}`;
    const list = grouped.get(scope) ?? [];
    list.push(record);
    grouped.set(scope, list);
    byRevision.set(`${scope}|${record.revision}`, record);
  }
  const activeMain: CorpusRecord[] = [];
  resolveStats(main, EVALUATION_AT, activeMain);
  if (!activeMain.length) throw new Error("No visible positive facts");
  const longRecords = activeMain
    .filter((record) => record.lengthBucket === "long" || record.lengthBucket === "xlong")
    .sort((a, b) => b.value.length - a.value.length);
  const dateTargets = activeMain.filter((record) => !record.depends.length);
  const dependencyRecords = activeMain.filter((record) => record.depends.length > 0);
  const topics = new Map<string, CorpusRecord[]>();
  for (const record of activeMain) {
    const key = `${record.owner}|${record.agentId}|${record.domain}|${record.topic}`;
    const list = topics.get(key) ?? [];
    list.push(record);
    topics.set(key, list);
  }
  const similarGroups = [...topics.values()].filter((group) => group.length >= 2);
  // A negative is not well-defined if the caller can legitimately retrieve
  // another record under the same number. Do not remove those records from
  // the corpus. Only choose bait queries whose number is foreign.
  const outsiders = records.filter((r) => r.owner !== "scale-user" || r.agentId !== "default");
  const foreignOnly = new Set(outsiders.map((r) => r.businessId));
  for (const r of records) {
    if (r.owner === "scale-user" && r.agentId === "default") foreignOnly.delete(r.businessId);
  }
  const baits = outsiders.filter((r) => foreignOnly.has(r.businessId));
  for (let i = 0; i < perCategory; i++) {
    const record = rng.pick(activeMain);
    queries.push(paraphraseQuery(record, i));
    queries.push(exactIdQuery(rng.pick(activeMain), i));
    queries.push(longTailQuery(longRecords[i % longRecords.length] ?? rng.pick(activeMain), i));
    if (similarGroups.length) {
      const group = similarGroups[i % similarGroups.length];
      queries.push(similarEntityQuery(group[i % group.length], group, i));
    } else {
      const target = rng.pick(activeMain);
      queries.push(similarEntityQuery(target, [target], i));
    }
    const dateTarget = rng.pick(dateTargets);
    const dateSiblings = grouped.get(
      `${dateTarget.owner}|${dateTarget.agentId}|${dateTarget.factKey}`,
    ) ?? [dateTarget];
    queries.push(specifiedDateQuery(dateTarget, dateSiblings, i));
    if (dependencyRecords.length) {
      const target = dependencyRecords[i % dependencyRecords.length];
      const dep = target.depends[0];
      const upstream = dep
        ? byRevision.get(`${target.owner}|${target.agentId}|${dep.key}|${dep.revision}`)
        : undefined;
      queries.push(dependencyQuery(target, upstream, i));
    }
    queries.push(noAnswerQuery(rng, i));
    if (baits.length) {
      const bait = mode === "capacity" ? baits[i % baits.length] : rng.pick(baits);
      queries.push(baitQuery(rng, bait, { owner: "scale-user", agentId: "default" }, i));
    } else if (mode === "capacity") {
      throw new Error("Cannot construct an unambiguous scope probe");
    }
  }
  if (
    mode === "capacity" &&
    queries.some((q) => q.owner !== "scale-user" || q.agentId !== "default")
  ) {
    throw new Error("Unscoped capacity probe");
  }
  return queries;
}

export function manifestFor(
  generated: ReturnType<typeof generateCorpus>,
  options: { count: number; seed: number; mode: "capacity" | "history"; version: string },
) {
  const digest = createHash("sha256");
  for (const record of generated.records) digest.update(JSON.stringify(record) + "\n");
  const queryText = generated.queries.map((query) => JSON.stringify(query)).join("\n") + "\n";
  return {
    version: options.version,
    seed: options.seed,
    mode: options.mode,
    count: options.count,
    evaluationAt: EVALUATION_AT,
    corpusSha256: digest.digest("hex"),
    queriesSha256: sha256(queryText),
    stats: generated.stats,
  };
}
