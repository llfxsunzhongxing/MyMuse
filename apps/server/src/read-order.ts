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

// Same effective day and no further clues. Keep score boundaries intact.
// Defer similar openings, never discard a candidate or collapse versions.
export function dayShortlist<T extends { score: number; value: string }>(
  rows: readonly T[],
  observed: (row: T) => boolean,
  tiebreak: (row: T) => number = () => 0,
) {
  const opening = (s: string) =>
    s
      .slice(0, 64)
      .split(/[。；;!?！？\n]/u, 1)[0]
      .trim();
  const selected: T[] = [];
  for (let start = 0; start < rows.length && selected.length < 8; ) {
    let end = start + 1;
    while (end < rows.length && rows[end].score === rows[start].score) end++;
    const distinct: T[] = [],
      deferred: T[] = [];
    const seen: Set<string>[] = [];
    const slots = 8 - selected.length;
    for (let i = start; i < end && distinct.length < slots; i++) {
      const row = rows[i];
      const s = opening(row.value);
      const grams = new Set<string>();
      for (let j = 1; j < s.length; j++) grams.add(s.slice(j - 1, j + 1));
      if (
        grams.size >= 8 &&
        seen.some((previous) => {
          let shared = 0;
          for (const g of grams) if (previous.has(g)) shared++;
          return shared * 100 >= 65 * (grams.size + previous.size - shared);
        })
      )
        deferred.push(row);
      else {
        distinct.push(row);
        seen.push(grams);
      }
    }
    selected.push(
      ...distinct
        .concat(deferred)
        .slice(0, slots)
        .sort(
          (a, b) =>
            Number(observed(b)) - Number(observed(a)) ||
            opening(b.value).length - opening(a.value).length ||
            tiebreak(b) - tiebreak(a),
        ),
    );
    start = end;
  }
  return selected;
}

// Fuse verified semantic neighbors with evidence from the question. Use
// relative positions only within a title tier. No new records are admitted.
export function semanticTies<
  T extends { revision: number; value: string; known: string; layer: string },
>(rows: T[], scores: ReadonlyMap<number, number> | undefined, subject: string, dayOnly: boolean) {
  const topic = normalized(subject);
  const weights = new Map<number, number>();
  const similarity = (r: T) => scores?.get(r.revision) ?? -1;
  const ranked = rows
    .filter((r) => similarity(r) >= 0.38)
    .sort((a, b) => similarity(b) - similarity(a));
  const order = new Map(ranked.map((r, i) => [r.revision, i]));
  for (const row of rows) {
    const body = normalized(row.value.slice(0, 192));
    const rank = order.get(row.revision);
    const position = body.indexOf(topic);
    const weight =
      (rank === undefined ? 0 : 1 / (1 + rank / 4)) +
      (position < 0 ? 0 : 0.4 / (1 + position / 12)) +
      (row.layer === "fact" ? 0.35 : 0);
    weights.set(row.revision, weight);
  }
  if (dayOnly && rows.length > 8) {
    // Within the same effective day cover different intake times and
    // semantic sources instead of presenting a run of consecutive imports.
    const byTime = rows.slice().sort((a, b) => Date.parse(a.known) - Date.parse(b.known));
    const anchors = new Set([byTime[0], byTime.at(-1)!]);
    for (const row of anchors) weights.set(row.revision, weights.get(row.revision)! + 0.22);
  }
  return weights;
}

// A business ID may be reused. Only reorder an explicit ID-only lookup;
// a shared ID in the body is not a reason to prefer that record.
export function idChoices<T extends { value: string }>(
  text: string,
  id: string | undefined,
  rows: T[],
  isGoal: (row: T) => boolean = () => false,
) {
  if (!id || rows.length < 2 || rows.length > 8) return;
  const intent = normalized(text).replaceAll(/\s+/gu, "");
  const marker = normalized(id);
  if (
    !intent.includes(marker) ||
    !/^(?:请)?(?:帮我)?(?:查找|查询|找出|查看|查)?(?:编号|单号)#(?:对应的?|的)?(?:记录|信息|资料)?[。.?？]?$/u.test(
      intent.replace(marker, "#"),
    )
  )
    return;
  // Bound the preview and count each character once to avoid repetition bias.
  const detail = (row: T) =>
    new Set(
      normalized(row.value.slice(0, 128))
        .replaceAll(marker, "")
        .match(/[\p{L}\p{N}]/gu) ?? [],
    ).size * (isGoal(row) ? 1.25 : 1);
  // Prioritize similarly informative active goals in the choice menu.
  // This never resolves an ambiguous identifier or grants permission.
  rows.sort((a, b) => detail(b) - detail(a));
}
