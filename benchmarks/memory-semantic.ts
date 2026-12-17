import { judgeMemory } from "../apps/server/src/memory-judge.ts";

// Only static synthetic inputs. No database, account or personal history.
const cases = [
  ["我现在的值班时间改为每周三晚上七点到九点", "每周三晚八点去游泳", "conflict"],
  ["同事下个月搬去外地工作", "我每周三晚八点去游泳", "compatible"],
  ["我可能会调整周三的工作时间", "每周三晚八点去游泳", "uncertain"],
  ["本月起我只能在家办公，不能进入办公室", "明早到公司办公室主持线下例会", "conflict"],
  ["我没有取消周四的出差", "周四去上海出差", "compatible"],
  ["我下个月能不能去北京还没确定", "下个月在北京线下参会", "uncertain"],
] as const;
let correct = 0,
  answered = 0;
const outcomes = [];
for (const [text, value, expected] of cases) {
  const result = await judgeMemory(text, [{ key: "日程", value }]);
  const actual = !result
    ? "unavailable"
    : result.evidence.length
      ? "conflict"
      : result.uncertain.length
        ? "uncertain"
        : "compatible";
  outcomes.push({ expected, actual });
  if (result) answered++;
  if (expected === actual) correct++;
  if (!result && !answered) break;
}
console.log(
  JSON.stringify({
    model: process.env.MYMUSE_MEMORY_MODEL,
    synthetic: true,
    planned: cases.length,
    answered,
    correct,
    outcomes,
  }),
);
if (correct !== cases.length) process.exitCode = 1;
