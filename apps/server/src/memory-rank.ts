// A singleton is just a row number. Longer posting lists store their used
// length in slot zero. Bound allocated slots, including unused capacity.
type Postings = Map<string, number | Uint32Array>;
export function prepareTerms(rows: { label: string }[]) {
  const index: Postings = new Map();
  let slots = 0;
  for (const [i, row] of rows.entries()) {
    for (const t of tokens(row.label)) {
      const ids = index.get(t);
      if (ids === undefined) {
        if (index.size >= 300000) return undefined;
        index.set(t, i);
      } else if (typeof ids === "number") {
        slots += 4;
        if (slots > 16000000) return undefined;
        index.set(t, Uint32Array.of(2, ids, i, 0));
      } else if (ids[0] + 1 < ids.length) {
        ids[++ids[0]] = i;
      } else {
        slots += ids.length;
        if (slots > 16000000) return undefined;
        const grown = new Uint32Array(ids.length * 2);
        grown.set(ids);
        grown[++grown[0]] = i;
        index.set(t, grown);
      }
    }
  }
  return index;
}
type RevisionRow = { label: string; revision: number };
type BaseTerms = { index: Postings; positions: Map<number, number>; created: number };
export type RevisionTerms = { base: BaseTerms; get: Postings["get"] };
// Reuse immutable postings across short validated suffixes. Translate hits to
// current authorized row positions before computing document frequencies.
export function revisionTerms(rows: RevisionRow[], base?: BaseTerms): RevisionTerms | undefined {
  if (
    base &&
    performance.now() - base.created < 30000 &&
    Math.abs(base.positions.size - rows.length) <= 256
  ) {
    const remap = new Int32Array(base.positions.size).fill(-1);
    const additions: RevisionRow[] = [];
    const positions: number[] = [];
    for (const [i, r] of rows.entries()) {
      const old = base.positions.get(r.revision);
      if (old !== undefined) remap[old] = i;
      else {
        additions.push(r);
        positions.push(i);
        if (additions.length > 256) break;
      }
    }
    if (additions.length <= 256) {
      const delta = prepareTerms(additions);
      if (delta)
        return {
          base,
          get(term) {
            const old = base.index.get(term),
              fresh = delta.get(term);
            const size = (ids: number | Uint32Array | undefined) =>
              typeof ids === "number" ? 1 : (ids?.[0] ?? 0);
            const result = new Uint32Array(1 + size(old) + size(fresh));
            const append = (
              ids: number | Uint32Array | undefined,
              positions: ArrayLike<number>,
            ) => {
              if (ids === undefined) return;
              const n = size(ids);
              for (let j = 1; j <= n; j++) {
                const mapped = positions[typeof ids === "number" ? ids : ids[j]];
                if (mapped >= 0) result[++result[0]] = mapped;
              }
            };
            append(old, remap);
            append(fresh, positions);
            return result[0] ? result : undefined;
          },
        };
    }
  }
  const index = prepareTerms(rows);
  if (!index) return;
  return {
    base: {
      index,
      positions: new Map(rows.map((r, i) => [r.revision, i])),
      created: performance.now(),
    },
    get: (term) => index.get(term),
  };
}
function joinCodeParts(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/([a-z])[-_ ]+(?=\d)/g, "$1");
}

// Only use intact interior terms as index predicates. A quoted fragment may
// end in AB- or AB-2 while the stored token is ab2026. The full original
// fragment (including punctuation) must still match after the lookup.
export function interiorTerms(phrase: string) {
  return tokens(
    joinCodeParts(phrase)
      .replace(/([a-z])[-_ ]+$/, "$1")
      .replace(/^[a-z0-9]+|[a-z0-9]+$/g, ""),
  );
}

// Document frequencies are computed only over the caller's current, scoped snapshot.
// Weight distinctive terms before the bounded sidecar rerank.
export function tokens(value: string) {
  const normalized = joinCodeParts(value)
    .replace(/公共汽车|公交车|巴士/g, "公交")
    .replace(/芫荽/g, "香菜")
    .replace(/电邮|电子邮件地址/g, "邮箱")
    .replace(/发货地点|邮寄地址/g, "收货地址")
    .replace(/计程车|的士/g, "出租车");
  const terms = new Set<string>();
  for (const [part] of normalized.matchAll(/[\p{Script=Han}]+|[a-z\d]+/gu)) {
    if (/^[a-z\d]/.test(part)) {
      terms.add(part);
      continue;
    }
    for (let i = 1; i < part.length; i++) terms.add(part.slice(i - 1, i + 1));
  }
  return terms;
}
// Expand only for ranking. No inference about availability or exact dates.
export function weekdayAliases(text: string) {
  const names = new Set<string>();
  if (/周末|双休/.test(text)) {
    names.add("六");
    names.add("日");
  }
  for (const match of text.matchAll(/(?:星期|礼拜|周)([一二三四五六日天])/g))
    names.add(match[1] === "天" ? "日" : match[1]);
  return [...names].flatMap((day) =>
    day === "日"
      ? ["周日", "星期日", "星期天", "礼拜日", "礼拜天"]
      : ["周" + day, "星期" + day, "礼拜" + day],
  );
}

// These are retrieval associations, never assertions about a person.
// Use the user's words only. Do not recursively expand generated hints.
const topics: [RegExp, string[]][] = [
  [/剪枝|修枝|修剪|园艺/, ["园艺", "园丁", "修剪", "修整", "枝条"]],
  [/证件照|寸照|登记照/, ["证件照", "照片", "底色", "一寸", "电子版"]],
  [/存哪|存放|保存位置|备份/, ["存放", "备份", "保存", "位置"]],
  [/搬家|迁居|搬迁|乔迁/, ["搬家", "乔迁", "搬运", "运输", "货运"]],
  [/忌口|忌食|饮食禁忌|食物过敏/, ["饮食", "避免", "过敏", "忌食", "医嘱"]],
  [/养车|汽车保养|首保|车.{0,6}保养/, ["汽车", "保养", "首保", "里程"]],
  [/续租|退租|租房/, ["租约", "房东", "房租", "押金"]],
  [/看病|挂号|就诊|复诊/, ["医院", "门诊", "复诊", "挂号"]],
  [/寄件|寄东西|邮寄/, ["邮寄", "收件", "地址", "快递"]],
  [/报修|维修|修理/, ["维修", "故障", "售后", "修理"]],
  [/缴费|交费|续费/, ["缴纳", "续费", "支付", "扣款"]],
];

// Soft subject evidence. Expand once from the question only, without
// changing stored facts or qualifying a row for execution.
const subjects = [
  ["差旅", "出差", "公务旅行"],
  ["民宿", "住宿", "旅店", "客栈", "酒店"],
  ["小舅子", "妻弟"],
  ["小姨子", "妻妹"],
  ["楼上", "上层住户"],
  ["楼下", "下层住户"],
  ["相机", "单反", "微单", "照相机"],
  ["保修", "质保", "保固"],
  ["酸奶机", "发酵机", "发酵小家电"],
  ["公积金", "住房账户", "住房储金"],

  ["暖气", "供暖", "供热", "采暖"],
  ["窗帘", "遮光布", "窗纱"],
  ["博物馆", "市博", "省博", "国博", "博物院"],
  ["洗衣机", "滚筒机", "波轮机"],
  ["公交卡", "交通卡", "交通储值卡", "乘车卡"],
  ["值班", "顶岗", "代班", "替班"],
  ["开会", "例会", "会议"],
  ["二手", "旧货", "旧款", "中古"],
  ["寒假", "冬季假期", "冬假"],
  ["西侧", "西区", "西边", "西面"],
  ["东侧", "东区", "东边", "东面"],

  ["毕业照", "离校合影", "毕业合影"],
  ["燃气", "天然气", "煤气"],
  ["验光", "配镜", "视光"],
  ["住院", "病房", "病区", "入院", "出院"],
  ["医院", "医疗机构", "门诊", "病房"],
  ["出租车", "打车", "出租汽车", "网约车", "的士"],
  ["报销", "报账", "报支"],
  ["停车", "车位", "泊车", "停车场"],
  ["续费", "续期", "续卡", "包月"],
  ["拉杆箱", "行李箱", "旅行箱"],
  ["密码锁", "锁具", "箱锁"],
  ["水表", "水费", "用水"],
  ["电驴", "电瓶车", "电动自行车", "电单车"],
  ["宠物狗", "小狗", "狗狗", "小犬", "犬只"],
  ["航空", "飞机", "航班", "空运"],
  ["查重", "相似度", "重复率"],
  ["助听器", "耳背机", "听力辅助"],
  ["校服", "学生制服", "学校制服"],
  ["钢琴", "立式琴", "三角琴"],
  ["调音", "校音", "调律"],
  ["智齿", "拔牙", "口腔", "牙医", "牙科"],
  ["电脑", "笔记本电脑", "办公本", "计算机"],
  ["蓝屏", "死机", "系统崩溃"],
  ["搬家", "搬迁", "迁居", "乔迁"],
  ["纸箱", "瓦楞箱", "打包箱"],
  ["游泳", "泳池", "水上训练"],
  ["望远镜", "观星", "天文镜"],
  ["小提琴", "弦乐器", "提琴"],
  ["面包机", "烘焙机"],
  ["团建", "集体出游", "集体活动"],
  ["家属", "亲属", "家人"],
  ["老家", "故乡", "乡下", "家乡"],
  ["合唱", "声乐", "练歌"],
  ["潜水", "水肺", "潜水证"],
  ["手冲", "滤杯", "滴滤"],
  ["学棋", "围棋", "棋类", "棋班"],
  ["番茄", "西红柿"],
  ["烤箱", "烘烤炉", "电烤炉"],
  ["彩排", "预演", "排演"],
  ["网课", "线上课程", "在线课程"],

  ["门禁卡", "出入证", "门卡", "门禁", "进出卡"],
  ["寄养", "宠物旅馆", "宠物住", "宠物酒店"],
  ["宽带", "网络中断", "光纤", "运营商"],
  ["演唱会", "音乐会", "音乐节", "巡演"],
  ["补办", "补卡", "补领", "换发"],
  ["雪具", "滑雪板", "滑雪装备"],
  ["国际漫游", "出国", "境外", "海外"],
  ["断电", "停电", "电力中断"],
  ["断粮", "禁食", "禁食水"],
  ["借书", "图书馆", "借阅", "还书"],
];
function subjectGroups(text: string) {
  return subjects.filter((group) => group.some((word) => text.includes(word)));
}
export function topicAliases(text: string) {
  // Generic meeting mentions describe many unrelated activities. Use
  // this group only to compare records already on the shortlist.
  const aliases = subjectGroups(text)
    .filter((group) => !group.includes("开会"))
    .flat()
    .filter((word) => !text.includes(word));
  return [
    ...new Set([
      ...topics.filter(([pattern]) => pattern.test(text)).flatMap(([, words]) => words),
      ...aliases,
    ]),
  ].slice(0, 20);
}

// A first-person phrase is weak evidence. It must overlap a known topic
// and never changes the subject, ownership or status of a stored fact.
export function personalMatch(text: string, label: string, topics: ReadonlySet<string>) {
  const self =
    /本人|我(?!们|家|的?(?:妈妈?|爸爸?|同事|朋友|孩子|爱人|妻子|丈夫|奶奶|爷爷|外婆|外公))/;
  if (!topics.size || !self.test(text) || !self.test(label)) return false;
  for (const term of topics) if (label.includes(term)) return true;
  return false;
}

function agreement(requested: string[], actual: string[]) {
  if (!requested.length || !actual.length) return 0;
  return actual.some((term) => requested.includes(term)) ? 0.3 : -0.25;
}

// Coarse subject overlap breaks ties in a read-only shortlist. Sharing a
// domain is not proof of identity, venue, or the validity of a booking.
// Only explicit, unambiguous scopes can disagree. A shared service or
// unknown setting should keep competing records in the result set.
// Direction is a soft tie-break only. Ignore ambiguous or mixed roles.
function role(text: string, travel = false) {
  const outgoing = travel
    ? /出口|驶出/.test(text)
    : /我(?:之前|曾经|已经|曾|已)?(?:答应|承诺)|^(?:已)?承诺(?:替|帮)/.test(text);
  const incoming = travel ? /入口|驶入/.test(text) : /(?:答应|承诺)(?:要)?(?:帮|替)我/.test(text);
  return outgoing === incoming ? 0 : outgoing ? 1 : -1;
}
function setting(text: string) {
  const home = /家里|家用|家庭|住宅|住家|居民用|公寓/.test(text);
  const work = /办公室|办公区|公司|单位|商铺|商用|店面/.test(text);
  return home === work ? 0 : home ? 1 : -1;
}

const contexts = [
  /家具|木工|茶几|书柜|衣柜|餐桌|桌椅|沙发|床架/,
  /餐具|杯子|瓷器|碗碟|盘子/,
  /园艺|修剪|剪枝|修枝|园丁|绿化/,
  /舞台剧|看戏|戏曲|话剧|剧院|歌剧/,
  /网费|宽带|上网费|光纤/,
  /话费|流量包|手机套餐|充值卡/,
  /孩子|女儿|小朋友|儿子|儿童|小孩/,
  /猫/,
  /狗|犬只|犬粮/,
  /家里的|家用|住宅|住家|居民用/,
  /商铺|商用|门店|店面/,
  /电话|热线|座机|手机号/,
  /家庭宽带|家用网络|个人宽带/,
  /证件照|寸照|白底照|蓝底照|红底照/,
  /护照|出入境|旅行证件/,
  /停车位|车位|车库|停车场/,
  /定金|押金|保证金|预付款/,
  /退款|退费|退回|返还|退还/,
  /托育|放学|接送|代接|接孩子|接娃|接小孩|接小朋友/,
  /托运|交运|行李额|行李箱|随身行李/,
  /演唱会|音乐会|音乐节|乐队|巡演|livehouse/i,
  /球赛|足球|篮球|联赛|体育场/,
  /宠物|寄养|狗狗|猫咪|养猫|养狗|犬只/,
  /门禁|通行证|出入证|进出卡|门卡/,
  /配镜|眼镜|镜片|验光|视力|眼科/,
  /网络中断|断网|宽带|光纤|网线|运营商/,
  /快递|包裹|代收|寄件|邮寄/,
  /疫苗|接种|打针|免疫/,
  /牙科|口腔|拔牙|看牙|补牙|洗牙/,
  /退租|租房|房租|房东|租约/,
  /收据|发票|报销|票据/,
  /火车|铁路|动车|高铁/,
  /指纹锁|门锁|钥匙|锁芯/,
  /外套|干洗|洗衣店|洗衣房/,
  /电费|电表|用电|电网/,
];

// Give a bounded tie-break to a concrete object in the user's question.
// Extract only grammatical anchors from the original, never from model hints.
function focusTerms(question: string) {
  const terms = new Set<string>();
  for (const match of question.matchAll(
    /[\p{Script=Han}]{1,2}(?:卡|证|券|险|凭证|手册|钥匙|合同|发票|账单|报告|申请表|收据|单据|清单)(?=[的丢弄掉在到去有没办怎需还哪该是何新，。？！?]|$)/gu,
  )) {
    const term = match[0].replace(/^[我哪的给办取了买借]/u, "");
    if (term.length >= 2) terms.add(term);
  }
  for (const match of question.matchAll(
    /(?:买|挑|送|订|换|领|借|用|穿|戴|收到|带|养)(?:过|到|来)?的(?:那?[件双本把台套张只盒个份辆瓶])?([\p{Script=Han}]{2,6}?)(?=是在|[是有还丢哪怎啥去装，。？！?]|什么时候|在哪|$)/gu,
  ))
    terms.add(match[1]);
  for (const [word] of question.matchAll(
    /(?:黑|白|黄|灰|橘|花|三花|狸花|金毛|布偶|奶牛|小|老)(?:猫|狗|犬)|(?:接种|打)?(?:疫苗|预防针)|(?:差旅|医疗|交通|办公|餐饮|住宿|培训)报销/gu,
  ))
    terms.add(word.replace(/^(?:接种|打)/u, ""));
  return [...terms];
}

function advice(value: string) {
  if (/(?:试过|做过|换了|上次|已(?:经|更换)|还是不|仍然|仍旧|又.{0,5}了|没(?:有)?用)/u.test(value))
    return -1;
  return /(?:可以|建议|需要|记得|应该|先|务必|请|检查|确认|再|最后)/u.test(value) ? 1 : 0;
}

// Reciprocal-rank fusion. Preserve both recall lanes and use only the
// original question for the independent lexical tie-breaker.
export function expandedOrder<T extends { label: string; value?: string }>(
  top: T[],
  concise: T[],
  text: string,
  subjectHints: string[] = [],
) {
  const literal = top.map((row, index) => ({ label: row.label, index, score: 0 }));
  const days = weekdayAliases(text);
  const kin = relationAliases(text);
  rankLocal([text, ...days, ...kin, ...topicAliases(text)].join(" "), literal);
  const subjectTerms = new Set(topicAliases(text));
  const requestedSetting = setting(text);
  const direction = role(text, true);
  const commitment = role(text);
  // Entrance/exit matters when the shortlist actually contains opposing
  // directions. A generic entrance must not outweigh a different event.
  const opposite =
    direction && top.some((row) => role(row.value ?? row.label, true) === -direction);
  const groups = subjectGroups(text);
  // First-party vocabulary prompt reserves its first four entries for
  // subject synonyms. Never give this extra weight to caller-supplied hints.
  const variants = subjectHints.filter((term) => term.length >= 2 && !text.includes(term));
  const relevant = contexts.filter((domain) => domain.test(text));
  const focus = focusTerms(text);
  const procedural = /(?:先.{0,6}(?:什么|哪|怎么)|怎么办理|应该怎么|如何处理)/u.test(text);
  const weights = literal.map(({ index }) => {
    const position = concise.indexOf(top[index]);
    if (text.length >= 8 && top[index].value === text) return Number.MAX_SAFE_INTEGER;
    const label = top[index].label;
    const value = top[index].value ?? label;
    const variant = variants.some((term) => value.includes(term));
    return (
      (focus.some((t) => value.includes(t)) ? 1.25 : 0) +
      (procedural && literal[index].score > 0 ? 0.6 * advice(value) : 0) +
      0.9 * ((opposite ? direction * role(value, true) : 0) + commitment * role(value)) +
      (variant ? (groups.length ? 0.2 : 0.65) : 0) +
      1.05 *
        Math.min(
          3,
          groups.filter((group) => group.some((word) => (top[index].value ?? label).includes(word)))
            .length,
        ) +
      0.5 * requestedSetting * setting(top[index].value ?? label) +
      (personalMatch(text, label, subjectTerms) ? 0.4 : 0) +
      0.6 *
        Math.min(2, relevant.filter((domain) => domain.test(top[index].value ?? label)).length) +
      agreement(days, weekdayAliases(label)) +
      2.5 * agreement(kin, relationAliases(label)) +
      1 / (5 + index) +
      (position < 0 ? 0 : 1 / (2 + position))
    );
  });
  literal.sort((a, b) => b.score - a.score);
  for (const [rank, item] of literal.entries()) {
    if (item.score > 0) weights[item.index] += 1 / (4 + rank);
  }
  return weights.map((_, i) => i).sort((a, b) => weights[b] - weights[a]);
}

export function relationAliases(text: string) {
  return [
    ["爷爷", "祖父"],
    ["奶奶", "祖母"],
    ["外婆", "姥姥", "外祖母"],
    ["外公", "姥爷", "外祖父"],
    ["妈妈", "我妈", "母亲"],
    ["爸爸", "我爸", "父亲", "老爸"],
    ["姨妈", "小姨"],
    ["姐姐", "我姐", "家姐"],
    ["哥哥", "我哥", "兄长"],
    ["弟弟", "我弟"],
    ["妹妹", "我妹"],
    ["表妹"],
    ["表弟"],
    ["表姐"],
    ["表哥"],
    ["堂兄", "堂哥"],
    ["堂弟"],
    ["堂姐"],
    ["堂妹"],
    ["小舅子", "妻弟"],
    ["小姨子", "妻妹"],
    ["大舅子", "妻兄"],
    ["大姨子", "妻姐"],
  ]
    .filter((group) =>
      group.some((word) => {
        const source = word === "祖父" || word === "祖母" ? text.replace(/外祖[父母]/g, " ") : text;
        return source.includes(word);
      }),
    )
    .flat();
}

export function rankLocal<T extends { label: string; score: number }>(
  query: string,
  rows: T[],
  index?: Pick<Postings, "get">,
  expanded = false,
  density?: Float64Array,
  anchors?: ReadonlySet<string>,
) {
  const wanted = tokens(query);
  if (!wanted.size || !rows.length) return;
  if (index) {
    // Accumulate directly into row scores, without allocating per-row match arrays.
    const sums = new Float64Array(rows.length);
    const distinct = expanded ? new Uint8Array(rows.length) : undefined;
    const identifiers = new Uint8Array(rows.length);
    let total = 0;
    for (const term of wanted) {
      const ids = index.get(term);
      if (ids === undefined) continue;
      const count = typeof ids === "number" ? 1 : ids[0];
      const weight = (1 + Math.log((rows.length + 1) / count)) ** 2;
      // Use linear IDF for coverage. Squaring it here rewards a single
      // incidental rare word more than several topical matches.
      const idf = Math.sqrt(weight);
      total += weight;
      const identifier = /^(?=.*[a-z])(?=.*\d)[a-z\d]{4,}$/.test(term);
      for (let j = 1; j <= count; j++) {
        const i = typeof ids === "number" ? ids : ids[j];
        sums[i] += weight;
        if (density) density[i] += idf * (anchors?.has(term) ? 2 : 1);
        if (distinct && count <= Math.sqrt(rows.length)) distinct[i] = 1;
        if (identifier) identifiers[i] = 1;
      }
    }
    const mailbox = /邮箱|收件人|电邮/.test(query);
    rows.forEach((row, i) => {
      row.score += identifiers[i];
      if (distinct?.[i]) row.score += 0.5;
      row.score += sums[i] / (total || 1);
      if (density) density[i] /= Math.max(16, row.label.length);
      if (mailbox && /邮箱|邮件地址/.test(row.label) && row.label.includes("@")) row.score += 1;
    });
    return;
  }
  const df = new Map<string, number>();
  const matches = rows.map(({ label }) => {
    const hit = Array.from(tokens(label)).filter((t) => wanted.has(t));
    for (const t of hit) df.set(t, (df.get(t) ?? 0) + 1);
    return hit;
  });
  const weights = new Map(
    Array.from(df, ([t, n]) => [t, (1 + Math.log((rows.length + 1) / n)) ** 2]),
  );
  const total = Array.from(weights.values()).reduce((a, b) => a + b, 0) || 1;
  rows.forEach((row, i) => {
    if (expanded && matches[i].some((t) => (df.get(t) ?? Infinity) <= Math.sqrt(rows.length)))
      row.score += 0.5;
    if (matches[i].some((t) => /^(?=.*[a-z])(?=.*\d)[a-z\d]{4,}$/.test(t))) row.score += 1;
    const sum = matches[i].reduce((a, t) => a + (weights.get(t) ?? 0), 0);
    row.score += sum / total;
    if (density)
      density[i] =
        matches[i].reduce(
          (a, t) => a + Math.sqrt(weights.get(t) ?? 0) * (anchors?.has(t) ? 2 : 1),
          0,
        ) / Math.max(16, row.label.length);
    if (
      /邮箱|收件人|电邮/.test(query) &&
      /邮箱|邮件地址/.test(row.label) &&
      row.label.includes("@")
    )
      row.score += 1;
  });
}

// A person can quote the original or supply a truncated opening and ask
// about the rest. An observation or a command still needs the conflict path.
export function literalLookup(query: string) {
  return parseLiteral(query, false);
}

// Only a bounded, read-only caller may use past-tense evidence. The
// observation and conflict paths always use the conservative parser above.
export function readFragment(query: string) {
  return parseLiteral(query, true);
}

function stillChanging(phrase: string) {
  // Account for completed changes and change *reports*. Keep every other
  // verb, especially a second instruction in an otherwise historical note.
  if (
    /^(?:删除|更新|取消|撤回|修改|不要|变更|改为|改成)|(?:(?<![申邀聘提报])请|务必|替我|帮我|立刻|立即|马上|现在|随后|然后|接着|再把|把这|帮忙|需要你)/u.test(
      phrase,
    )
  )
    return phrase;
  return (
    phrase
      .replace(
        /(?:已(?:经|被)?|曾经?|刚刚|此前|先前|被)(?:更新|取消|作废|撤回|删除|变更|改为|改成|修改|停用|失效)/gu,
        "",
      )
      // A documented condition ("cancellations require written approval")
      // can be part of a quoted opening. Strip only the noun in that clause.
      .replace(
        /((?:备注|规定|规则|说明|条款|须知|政策)\s*[：:,，]\s*)(?:变更|取消|修改|更新)(?=(?:需(?:要)?|须|必须)[^。；;，,！？!?\n]{0,16}(?:审批|评审|核实|审核|确认|签字|登记|同意)(?:[。；;，,]|$))/gu,
        "$1",
      )
      // A recorded handoff can describe the new value and the responsible
      // party without a past-tense marker. Require another clause of detail.
      // No bare "change to", imperative subject or second change qualifies.
      .replace(
        /^([^。；;，,！？!?\n]{1,42}?)(?:改成|改为)(?=[^。；;，,！？!?\n]{1,48}[，,；;]\s*由[^。；;，,！？!?\n]{2,40}[，,；;]\s*[^。；;，,！？!?\n]{2,})/u,
        (part, subject: string) =>
          /把|请|将|要|需|应当|希望|麻烦|能否|帮|准备|打算|计划|拟/u.test(subject) ||
          /(?:^|[，,；;。])\s*(?:发给|联系|发送|通知|转发|新增|提醒|拨打|转账|付款|下单|提交|安排|执行|转给|再|并|去|让|请|将|把)/u.test(
            phrase,
          )
            ? part
            : subject,
      )
      .replace(/的(?:变更|更新|修改)(?=记录|需求|说明|日期|时间|历史|日志|版本|次数)/gu, "")
      .replace(
        /(?:通知|确认|公告|宣布|得知|获悉)[^。！？!?\n；;]{1,80}?[,，](?:改成|改为)/gu,
        (part) => part.slice(0, -2),
      )
  );
}

// Recognize the question even when the opening cannot safely be read as
// a quotation. In that case a read-only UI must not show a loose guess.
export function clippedQuestion(query: string) {
  return /^(.{8,160}?)(?:…{1,3}|\.{3,6})\s*((?:这|那)(?:条|段|份)(?:记录|笔记|原文|内容|备忘录|文字)(?:的)?(?:最后|末尾|后面|后半段|结尾|下文|后续)(?:还|又)?(?:提到|写|说|讲|是|有)(?:了|的|的是)?(?:什么|哪些内容)[?？])/u.exec(
    query.trim(),
  );
}

function parseLiteral(query: string, readOnly: boolean) {
  const quotes = [...query.matchAll(/「([^」]+)」|“([^”]+)”|"([^"]+)"/gu)];
  const change = /取消|变更|改成|改为|停用|失效|禁止|作废|不能|不可|不要|撤回|删除|修改|更新/u;
  let needle: string;
  let intent: string;
  if (quotes.length === 1) {
    intent = query.replace(quotes[0][0], "");
    if (!/查找|查询|找一下|找出|对应.{0,6}记录|原文|检索/u.test(intent) || change.test(intent))
      return;
    needle = quotes[0][1] ?? quotes[0][2] ?? quotes[0][3];
  } else {
    const prefix = clippedQuestion(query);
    if (
      !prefix ||
      prefix[0] !== query.trim() ||
      quotes.length ||
      change.test(readOnly ? stillChanging(prefix[1]) : prefix[1]) ||
      /^(?:请|帮我|替我|立即|立刻|现在)/u.test(prefix[1])
    )
      return;
    needle = prefix[1];
    intent = prefix[2];
  }
  const normalize = (v: string) => v.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  const phrase = normalize(needle).trim();
  if (Array.from(phrase).length < 8) return;
  return Object.assign((text: string) => normalize(text).includes(phrase), { phrase, intent });
}

// Stable descending traversal. Stop as soon as enough distinct families
// have been selected, without sorting or normalizing the entire snapshot.
export function* denseOrder(scores: ArrayLike<number>, minimum = 0.3) {
  const heap = new Uint32Array(scores.length);
  let n = 0;
  for (let i = 0; i < scores.length; i++) if (scores[i] >= minimum) heap[n++] = i;
  const higher = (a: number, b: number) =>
    scores[a] > scores[b] || (scores[a] === scores[b] && a < b);
  function sink(i: number) {
    const item = heap[i];
    while (i * 2 + 1 < n) {
      let child = i * 2 + 1;
      if (child + 1 < n && higher(heap[child + 1], heap[child])) child++;
      if (!higher(heap[child], item)) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = item;
  }
  for (let i = (n >> 1) - 1; i >= 0; i--) sink(i);
  while (n) {
    yield heap[0];
    heap[0] = heap[--n];
    if (n) sink(0);
  }
}

// A close lexical tie is only a reason to ask. It is not a contradiction,
// does not change ranking and cannot authorize a write.
export function needsClarification(query: string, first: string, other: string) {
  if (first === other || first === query || other === query) return false;
  const shared = Array.from(query.matchAll(/[\p{Script=Han}a-z\d]{3,}/giu)).some(([part]) => {
    for (let i = 0; i + 3 <= part.length; i++) {
      const phrase = part.slice(i, i + 3);
      if (first.includes(phrase) && other.includes(phrase)) return true;
    }
    return false;
  });
  const focus = focusTerms(query);
  if (focus.some((t) => first.includes(t) !== other.includes(t))) return false;
  const objectMatch = focus.some((t) => first.includes(t) && other.includes(t));
  if (!shared && !objectMatch) return false;
  if (
    /(?:先.{0,6}(?:什么|哪|怎么)|怎么办理|应该怎么|如何处理)/u.test(query) &&
    advice(first) * advice(other) < 0
  )
    return false;
  let support = 0;
  for (const word of tokens(query)) {
    const a = first.includes(word),
      b = other.includes(word);
    if (a !== b) return false;
    if (a) support++;
  }
  for (const group of subjectGroups(query)) {
    if (group.some((s) => first.includes(s)) !== group.some((s) => other.includes(s))) return false;
  }
  return support >= 2 || (objectMatch && support > 0);
}
