// Rank already authorized rows only. No date, identity, or answer is inferred
// from an identifier sequence or a memory's popularity.
import { clippedQuestion } from "./memory-rank.ts";

function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

type Literal = { phrase: string; intent: string };

// A request for related records is a discovery request, not a question about
// one particular record. A possible match still cannot authorize any action.
export function asksForMatches(intent: string) {
  return /^(?:请)?(?:帮我|给我|替我)?(?:查找|查询|检索|找一下|找出)(?:一下)?(?:所有|全部)?(?:和|与|跟)?(?:相关(?:联)?的?|所有|全部|匹配的?)(?:记录|笔记|资料|备忘录|信息)[.。？?!！]?$/u.test(
    intent.normalize("NFKC").replace(/\s+/gu, ""),
  );
}

export function quoteRelevance(text: string, quote: Literal) {
  const clipped = clippedQuestion(text);
  const continuation = Boolean(
    clipped && clipped[0] === text.trim() && clipped[2] === quote.intent,
  );
  const needle = normalized(quote.phrase);
  return (value: string) => {
    const body = normalized(value);
    const i = body.indexOf(needle);
    if (i < 0) return 0; // Only the key or the next step matched.
    // A quoted opening is stronger evidence than a mention in a footnote.
    const origin = i === 0 ? 6 : 2;
    if (!continuation) return origin;
    // When a user asks about the rest of a passage, favour a genuine
    // continuation over a short reminder repeating the same heading. Saturate
    // and penalize repetitive padding. Even a large gap never means unique.
    const rest = body
      .slice(i + needle.length)
      .trim()
      .slice(0, 2048);
    const terms = rest.match(/[\p{L}\p{N}]/gu);
    if (!terms?.length) return origin;
    const information = Math.min(terms.length, new Set(terms).size * 8);
    return origin + 2 + Math.log2(1 + information) * 0.9;
  };
}

export function titleWeight(key: string, topic: string) {
  const label = normalized(key);
  const subject = normalized(topic);
  if (label === subject) return 12;
  if (label.split(/[:._/-]/u).some((part) => part.trim() === subject)) return 9;
  return label.includes(subject) ? 7 : 4;
}
