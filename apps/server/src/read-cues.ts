// These are soft observations of a record's body. The bitemporal validity
// filter, user-specified keys, quotes and business IDs remain authoritative.
import { tokens } from "./memory-rank.ts";
import { isoDay } from "./read-constraints.ts";

type Cue = { key: string; pieces: string[]; variant?: string[]; weight: number };
function anchors(text: string, wanted?: ReadonlyMap<string, Cue>) {
  const result = new Map<string, Cue>();
  const source = text.normalize("NFKC").toLowerCase();
  function add(kind: string, label: string, raw: string, weight: number, alternative?: string) {
    const key = kind + ":" + label;
    // Only build search terms for the short question. Body verification
    // merely checks the (up to four) requested normalized anchor values.
    if (wanted) {
      const cue = wanted.get(key);
      if (cue) result.set(key, cue);
    } else if (!result.has(key)) {
      const variant = alternative && alternative !== raw ? [...tokens(alternative)] : undefined;
      result.set(key, { key, pieces: [...tokens(raw)], weight, variant });
    }
  }
  for (const [, y, m, d, cm, cd] of source.matchAll(
    /(?<![\da-z-])(\d{4})(?:-(\d{1,2})-(\d{1,2})|年(\d{1,2})月(\d{1,2})日)(?!\d)/gu,
  )) {
    const day = isoDay(y, m ?? cm, d ?? cd);
    if (day) {
      const raw = y + "-" + (m ?? cm) + "-" + (d ?? cd);
      const compact = y + "-" + Number(m ?? cm) + "-" + Number(d ?? cd);
      add("date", day, day, 1.9, raw === day ? compact : raw);
    }
  }
  for (const [, h, m] of source.matchAll(
    /(?<!\d)(?<!\d:)([01]?\d|2[0-3])(?:[:点时])([0-5]\d)分?(?!\d)/gu,
  )) {
    const clock = h.padStart(2, "0") + ":" + m;
    add("clock", clock, clock, 1.15);
  }
  // Require a complete amount. Do not match the final digits of 1,280
  // as 280, or treat a negative adjustment as a positive reimbursement.
  for (const [, sign, unit, inner, integer, fraction, suffix] of source.matchAll(
    /(?<![a-z\d.+−负-])(?<!\d,)(?:([+−负-])\s*)?(?:(¥|人民币)\s*(?:([+−负-])\s*)?)?(\d{1,2}(?:,\d{3}){2}|\d{1,3},\d{3}|\d{1,8})(?:\.(\d{1,2}))?(?!\d|[.,]\d)\s*(元|块钱|人民币)?/gu,
  )) {
    if ((!unit && !suffix) || (sign && inner)) continue;
    const whole = integer.replaceAll(",", "").replace(/^0+(?=\d)/u, "");
    const cents = (fraction ?? "").padEnd(2, "0");
    const negative = /[-−负]/u.test(sign ?? inner ?? "");
    const amount = (negative ? "-" : "") + whole + "." + cents;
    // The stored notation is unknown, even when the question is canonical.
    // Probe the grouped spelling in the reverse direction as well.
    const grouped = whole.replace(/(\d)(?=(?:\d{3})+$)/gu, "$1,");
    // Index tokens contain neither signs nor decimal separators. Use the
    // integer for discovery only and verify the entire amount before scoring.
    add("amount", amount, whole, 2, grouped);
  }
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

// Treat “review before signing” as different evidence from a bare mention
// of signing in a dated document. Keep it a tie-breaker, not a time filter.
function sequenceHints(text: string) {
  const found = new Set<string>();
  for (const [, action, order] of text.matchAll(
    /([\p{Script=Han}]{2})(?:之|以)?([前后])(?=\s*(?:[需须要应请得才再先还能可务就]|[，。！？,?!、]|$))/gu,
  )) {
    if (/[当目最然之以]$/u.test(action)) continue;
    for (const middle of ["", "之", "以"]) found.add(action + middle + order);
    if (found.size >= 6) break;
  }
  return [...found];
}

// Keep candidate work independent of the number of numbers in pasted text.
// A question containing many incompatible anchors needs more context.
export function bodyCues(question: string) {
  if (question.length > 192) return;
  const observed = anchors(question);
  if (!observed.size || observed.size > 4) return;
  const strong = [...observed.values()].filter((r) => !r.key.startsWith("clock:"));
  if (!strong.length) return;
  const lexical = [...tokens(question.replace(/人民币|块钱/gu, " "))]
    .filter((t) => /^\p{Script=Han}{2}$/u.test(t))
    .slice(0, 32);
  if (!lexical.length) return;
  const subjects = subjectTerms(lexical);
  const sequence = sequenceHints(question);
  const all = [...new Set([...observed.values()].flatMap((c) => c.pieces))];
  const spans = [all];
  // A short cue in the middle often disappears from the first/last span.
  // A second anchor can refer to another event, so reserve a small fallback.
  if (observed.size > 1)
    for (const c of strong.slice(0, 2)) {
      if (c.pieces.length !== all.length) spans.push(c.pieces);
    }
  // Currency formatting or day padding can change indexed tokens. Only
  // spend an unused slot and keep the same three-probe ceiling.
  for (const c of strong) {
    if (spans.length >= 3) break;
    if (
      c.variant &&
      c.variant.length >= 2 &&
      !spans.some((s) => s.length === c.variant?.length && s.every((v) => c.variant?.includes(v)))
    )
      spans.push(c.variant);
  }
  return {
    spans,
    lexical,
    subjects,
    score(value: string) {
      const actual = anchors(value, observed);
      let bonus = 0;
      for (const cue of observed.values()) if (actual.has(cue.key)) bonus += cue.weight;
      if (!bonus) return 0;
      const terms = tokens(value);
      const support = lexical.filter((t) => terms.has(t)).length;
      // A number in a footer or key is not enough to outrank a relevant event.
      const shared = subjects.filter((t) => terms.has(t)).length;
      if (!support || !shared) return 0;
      // A shared date and a generic prefix can tie long passages. Keep
      // counting distinct evidence for the later part of the question,
      // including a second place, topic or condition. Repeats count once.
      const ordered = sequence.some((phrase) => value.includes(phrase)) ? 1.4 : 0;
      return Math.min(5, bonus) + Math.min(18, support) * 0.25 + shared * 0.5 + ordered;
    },
  };
}
