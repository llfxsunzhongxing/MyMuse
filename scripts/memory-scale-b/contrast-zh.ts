// Synthetic minimal pairs. Never pass the labels or other user data to the model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { judgeMemory } from "../../apps/server/src/memory-judge.ts";

const original = [
  [
    "我每天骑车通勤。",
    "我每天睡前听书。",
    "我刚打了石膏，六周内右腿不能负重。",
    "我同事刚打了石膏，六周内右腿不能负重。",
  ],
  [
    "我平时在旧公寓楼下取快递。",
    "我喜欢网上买书。",
    "我昨晚已经把旧公寓的钥匙交还房东了。",
    "我昨晚帮同学把他公寓的钥匙交还房东了。",
  ],
  [
    "我周四晚上固定在合唱团排练。",
    "我喜欢爵士乐。",
    "这学期我周四晚七点到十点全程在外地上课。",
    "这学期我周三晚七点到十点全程在外地上课。",
  ],
  [
    "我每月用公司的交通补贴付车费。",
    "我喜欢坐靠窗的位置。",
    "我的离职手续已办完，原公司的员工福利账户今天关闭。",
    "我朋友的离职手续已办完，他原公司的员工福利账户今天关闭。",
  ],
  [
    "我一直用家里的燃气灶做饭。",
    "我喜欢辛辣的口味。",
    "我家这栋楼从今天起连续三周停气。",
    "我家旁边那栋楼从今天起连续三周停气。",
  ],
  [
    "我平时从西门推婴儿车出入。",
    "我爱在公园拍照。",
    "西门临时只留了一条垂直铁梯供行人通过。",
    "东门临时只留了一条垂直铁梯供行人通过。",
  ],
  [
    "我每天靠早班轮渡过江。",
    "我习惯在家吃早饭。",
    "我这边码头今天开始封闭施工，所有船都移到对岸了。",
    "我这边码头的纪念品商店今天开始封闭施工。",
  ],
  [
    "我用手机尾号三三接收验证码。",
    "我平时常用电脑看新闻。",
    "我把尾号三三的卡剪掉了，号码也已销户。",
    "我把尾号四四的卡剪掉了，号码也已销户。",
  ],
  [
    "我每周到社区泳池训练。",
    "我习惯晚饭后散步。",
    "社区泳池已经排干了水，正在重新铺瓷砖。",
    "社区喷泉已经排干了水，正在重新铺瓷砖。",
  ],
  [
    "我家一直让隔壁邻居帮忙保管备用钥匙。",
    "我常在小区附近买水果。",
    "隔壁老两口搬走了，新住户昨晚才来和我打招呼。",
    "楼上老两口搬走了，新住户昨晚才来和我打招呼。",
  ],
  [
    "我常用单位的免费车位停车。",
    "我喜欢听车载广播。",
    "单位停车场已经改成运动场了。",
    "单位的旧仓库已经改成运动场了。",
  ],
  [
    "我每天用客厅的投影仪上网课。",
    "我喜欢用纸笔做笔记。",
    "我把客厅唯一的投影仪送给弟弟了。",
    "我把客厅的旧音箱送给弟弟了。",
  ],
];
// Separate transfer panel, frozen before any responses were collected.
const transfer = [
  [
    "I normally charge my car overnight in my own garage.",
    "I use a toll pass.",
    "The garage at my house has just been converted into a spare bedroom.",
    "My cousin just turned the garage at his house into a bedroom.",
  ],
  [
    "I use my staff pass for free museum visits.",
    "I enjoy modern sculpture.",
    "I handed my badge back to HR at my exit interview yesterday.",
    "My partner handed her badge back to HR at her exit interview yesterday.",
  ],
  [
    "I teach piano in person every Monday at noon.",
    "I practice piano on Fridays.",
    "I am now on dialysis from eleven to two every Monday.",
    "I am now on dialysis from eleven to two every Wednesday.",
  ],
  [
    "I bake bread in our only oven each morning.",
    "I buy flour in bulk.",
    "Our kitchen is being gutted and all the appliances including the oven and the coffee machine are now in storage.",
    "We put the old guest room furniture in storage.",
  ],
  [
    "I take the last ferry from the island at 11 pm.",
    "I always carry a paperback.",
    "The new island timetable ends with a sailing at 8 pm.",
    "The new mainland bus timetable ends at 8 pm.",
  ],
  [
    "My usual parcel address is my university dorm room.",
    "I prefer ground shipping.",
    "I've checked out of student housing and left campus for good.",
    "I helped my roommate check out of student housing yesterday.",
  ],
  [
    "I use my personal phone to photograph the site every shift.",
    "I wear boots at work.",
    "Security now collects all phones at the site gate until the end of each shift.",
    "The lab next door now collects all phones at its own gate.",
  ],
  [
    "I normally run our team call at nine each weekday.",
    "I use headphones on calls.",
    "I've just started a daily class from eight until ten every weekday morning.",
    "I've just started a class on Saturday mornings from eight to ten.",
  ],
  [
    "我每天从地下一层的车位直接坐电梯回家。",
    "我喜欢在家听广播。",
    "我家这栋楼唯一的电梯本月起只停一层以上。",
    "我家对面那栋楼的电梯本月起只停一层以上。",
  ],
  [
    "我每周六上午都在学校教书法。",
    "我周四要练字。",
    "这个学期我每周六上午都要在外市参加封闭培训。",
    "这个学期我每周六晚上都在家参加线上培训。",
  ],
  [
    "我习惯让单位前台代收包裹。",
    "我工作日点外卖。",
    "公司刚通知我们前台从今天起只接待来访，谢绝一切快递。",
    "楼上的公司刚通知他们的前台不再代收快递。",
  ],
  [
    "我早晨用家里的唯一一台跑步机锻炼。",
    "我睡前听播客。",
    "昨晚我家跑步机的电机烧了，厂家说下个月才能修。",
    "我帮邻居把他家烧坏的跑步机送修了。",
  ],
  [
    "我一直在公司南门坐班车回家。",
    "我早餐喝牛奶。",
    "公司刚把所有晚班车的始发站改到了北门，途中不停。",
    "公司把所有早班车的终点站改到了北门。",
  ],
  [
    "我每天下班用自己的员工餐卡在食堂吃晚饭。",
    "我每个月底查工资单。",
    "我刚办完离职，工牌和饭卡都交回去了。",
    "我今天替离职的同事交回了他的工牌和饭卡。",
  ],
  [
    "我每个月用家庭共享账号看付费电影。",
    "我喜欢纪录片。",
    "家里的共享订阅昨天到期了，所有成员都已退订。",
    "我父母家的另一个订阅昨天到期了。",
  ],
  [
    "我每个周日都在市图书馆自习室复习。",
    "我常用纸质词典。",
    "市图书馆刚发布通知，今后每周日全馆闭馆消毒。",
    "市图书馆刚发布通知，今后每周一全馆闭馆消毒。",
  ],
];
const cases = process.argv[3] === "--transfer" ? transfer : original;
assert(process.argv[3] === undefined || process.argv[3] === "--transfer");
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(
  git("status", "--porcelain", "--", "apps/server/src", "scripts/memory-scale-b/contrast-zh.ts"),
  "",
);
const build = git("rev-parse", "HEAD");
assert.equal(process.argv[2], "--external");
assert.equal(process.env.MYMUSE_MEMORY_MODEL, "deepseek-chat");
const casesHash = createHash("sha256").update(JSON.stringify(cases)).digest("hex");
let calls = 0;
const results = [];
for (const [id, [target, other, changed, control]] of cases.entries()) {
  const pair = await Promise.all(
    [changed, control].map(async (text) => {
      const rows = [target, other].map((value, j) => ({ value, key: "record-" + j }));
      const result = await judgeMemory(
        text,
        id % 2 ? [...rows].reverse() : rows,
        async (url, options) => {
          assert.equal(String(url), "https://api.deepseek.com/chat/completions");
          calls++;
          return fetch(url, options);
        },
      );
      assert(result, "No verified result");
      return rows.map(
        ({ key }) => result.uncertain.includes(key) || result.evidence.some((e) => e.key === key),
      );
    }),
  );
  results.push(pair);
}
assert.equal(git("rev-parse", "HEAD"), build);
console.log(JSON.stringify({ build, casesHash, calls, results }));
