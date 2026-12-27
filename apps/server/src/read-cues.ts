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

// Keep candidate work independent of the number of numbers in pasted text.
// A question containing many incompatible anchors needs more context.
export function bodyCues(question: string) {
  if (question.length > 192) return;
  const observed = anchors(question);
  if (!observed.size || observed.size > 4) return;
  const strong = [...observed.values()].filter((r) => !r.key.startsWith("clock:"));
  if (!strong.length) return;
  const lexical = [...tokens(question)].filter((t) => /^\p{Script=Han}{2}$/u.test(t));
  if (!lexical.length) return;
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
    lexical: lexical.slice(0, 32),
    score(value: string) {
      const actual = anchors(value);
      let bonus = 0;
      for (const cue of observed.values()) if (actual.has(cue.key)) bonus += cue.weight;
      if (!bonus) return 0;
      const terms = tokens(value);
      const support = lexical.filter((t) => terms.has(t)).length;
      // A number in a footer or key is not enough to outrank a relevant event.
      return support ? Math.min(5, bonus) + Math.min(8, support) * 0.19 : 0;
    },
  };
}
