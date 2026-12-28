// Synthetic minimal pairs. Never pass the labels or other user data to the model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { judgeMemory } from "../../apps/server/src/memory-judge.ts";

const cases = [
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
