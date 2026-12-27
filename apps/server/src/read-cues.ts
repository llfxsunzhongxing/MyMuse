// These are soft observations of a record's body. The bitemporal validity
// filter, user-specified keys, quotes and business IDs remain authoritative.
import { tokens } from "./memory-rank.ts";
import { isoDay } from "./read-constraints.ts";

type Cue = { key: string; pieces: string[]; weight: number };
function anchors(text: string) {
  const result = new Map<string, Cue>();
  const source = text.normalize("NFKC").toLowerCase();
  function add(kind: string, label: string, raw: string, weight: number) {
    const key = kind + ":" + label;
    if (!result.has(key)) result.set(key, { key, pieces: [...tokens(raw)], weight });
  }
  for (const [, y, m, d, cm, cd] of source.matchAll(
    /(?<![\da-z-])(\d{4})(?:-(\d{1,2})-(\d{1,2})|年(\d{1,2})月(\d{1,2})日)(?!\d)/gu,
  )) {
    const day = isoDay(y, m ?? cm, d ?? cd);
    if (day) add("date", day, day, 1.9);
  }
  for (const [raw, h, m] of source.matchAll(
    /(?<!\d)([01]?\d|2[0-3])(?:[:点时])([0-5]\d)分?(?!\d)/gu,
  ))
    add("clock", h.padStart(2, "0") + ":" + m, raw, 1.15);
  for (const [raw, sum] of source.matchAll(
    /(?<![\d.])(\d{2,8}(?:\.\d{1,2})?)\s*(?:元|块钱|人民币)/gu,
  ))
    add("amount", String(Number(sum)), raw, 2);
  return result;
}

// Intersect numeric postings with a few subject terms BEFORE the row cap.
// Otherwise a busy day can fill the entire page with the earliest imported
// topic. Prefer independent word pairs near clause starts, skipping filler.
// These are recall probes only: the vector pool remains independent.
function subjectTerms(lexical: string[]) {
  const selected: string[] = [];
  for (const term of lexical) {
    if (
      /^(?:我|的|是|在|与|和|把|从|于|要|帮|查|请|这|那|能|有|还|再|到|去|了|吗|呢|没|想|日|年|月)|[的了是否要我吗呢在与]$|^(?:什么|时候|哪里|哪个|哪次|需要|确认|可以|记录|知道|帮忙|一下|怎么|为何|相关|之前|之后|不是|当时|情况|原来|事情|已经|现在|当初|还有|原定)$/u.test(
        term,
      )
    )
      continue;
    if (selected.at(-1)?.[1] === term[0]) continue;
    selected.push(term);
    if (selected.length === 5) break;
  }
  return selected.length ? selected : lexical.slice(0, 3);
}

// Keep candidate work independent of the number of numbers in pasted text.
// A question containing many incompatible anchors needs more context.
export function bodyCues(question: string) {
  if (question.length > 192) return;
  const observed = anchors(question);
  if (!observed.size || observed.size > 4) return;
  const strong = [...observed.values()].filter((r) => !r.key.startsWith("clock:"));
  if (!strong.length) return;
  const lexical = [...tokens(question)].filter((t) => /^\p{Script=Han}{2}$/u.test(t)).slice(0, 32);
  if (!lexical.length) return;
  const subjects = subjectTerms(lexical);
  const all = [...new Set([...observed.values()].flatMap((c) => c.pieces))];
  const spans = [all];
  // A short cue in the middle often disappears from the first/last span.
  // A second anchor can refer to another event, so reserve a small fallback.
  if (observed.size > 1)
    for (const c of strong.slice(0, 2)) {
      if (c.pieces.length !== all.length) spans.push(c.pieces);
    }
  return {
    spans,
    lexical,
    subjects,
    score(value: string) {
      const actual = anchors(value);
      let bonus = 0;
      for (const cue of observed.values()) if (actual.has(cue.key)) bonus += cue.weight;
      if (!bonus) return 0;
      const terms = tokens(value);
      const support = lexical.filter((t) => terms.has(t)).length;
      // A number in a footer or key is not enough to outrank a relevant event.
      const shared = subjects.filter((t) => terms.has(t)).length;
      if (!support || !shared) return 0;
      return Math.min(5, bonus) + Math.min(8, support) * 0.19 + Math.min(3, shared) * 0.38;
    },
  };
}
