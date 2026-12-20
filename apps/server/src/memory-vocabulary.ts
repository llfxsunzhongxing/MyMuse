import { z } from "zod";
import { childSignal } from "./budget.ts";

const terms = z.object({ terms: z.array(z.string().trim().min(1).max(16)).min(3).max(20) });
export async function expandQuestion(text: string, send: typeof fetch = fetch) {
  const key = process.env.MYMUSE_MEMORY_API_KEY;
  const model = process.env.MYMUSE_MEMORY_MODEL;
  if (!key?.trim() || !model?.trim()) return [];
  try {
    const response = await send("https://api.deepseek.com/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: childSignal(6500),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 400,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              '请为一个中文个人助理查询生成检索关键词。只返回 JSON {"terms":["词语",...]}， 12 至 14 个。目标是跨词表检索，尽量不重复题目已有的字词。前半覆盖所有核心概念的替代说法（下位物品、活动别名、正式术语、服务机构）。后半模拟过去的个人备忘录，用3至8字的具体短语，覆盖可能的解决方法、使用的工具、服务或凭据、结果。特别注意问题中的物品或活动在答案里常常用另一种名字表示。避免问句、泛词和具体人名、品牌、日期。不得回答问题。',
          },
          { role: "user", content: JSON.stringify({ question: text }) },
        ],
      }),
    });
    if (!response.ok) return [];
    const data = (await response.json()) as { choices: { message: { content: string } }[] };
    const parsed = terms.parse(JSON.parse(data.choices[0].message.content));
    return [
      ...new Set(parsed.terms.filter((t) => t.length >= 2 && /^[\p{L}\p{N} ]+$/u.test(t))),
    ].slice(0, 16);
  } catch {
    return [];
  }
}
