// Reject unsupported clues before search sees a rewritten question.
// This catches mechanical fabrication, not every possible change of meaning.
const normalize = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "");
const businessId = /[a-z]{2}-\d{4}-\d{5}|某单号|单号|编号|记录号|标识符|链接|[「」“”"]|^\d+[:：]/iu;

export function acceptableCue(body: string, question: unknown): question is string {
  if (
    typeof question !== "string" ||
    question.length < 12 ||
    question.length > 90 ||
    businessId.test(question) ||
    /[\r\n]/u.test(question)
  )
    return false;
  const text = normalize(body),
    q = normalize(question);
  const anchors = text.match(/20\d\d-\d\d-\d\d|(?<!\d)\d{2,}(?:\.\d+)?元/gu) ?? [];
  if (!anchors.some((a) => q.includes(a))) return false;
  // Preserve numeric boundaries: stripping whitespace first glues a day
  // and an hour (e.g. "09 17:30" becomes "0917:30").
  const digits = new Set(body.normalize("NFKC").match(/\d+/gu));
  if (
    question
      .normalize("NFKC")
      .match(/\d+/gu)
      ?.some((n) => !digits.has(n))
  )
    return false;
  // Keep one detail besides the numeric anchor. Disallow copying a
  // contiguous clause and appending a generic search request.
  const words = q.match(/[\p{Script=Han}]+/gu) ?? [];
  let shared = false;
  for (const word of words) {
    for (let i = 0; i + 1 < word.length; i++) {
      if (text.includes(word.slice(i, i + 2))) shared = true;
      if (i + 11 <= word.length && text.includes(word.slice(i, i + 11))) return false;
    }
  }
  return shared && !text.includes(q);
}

// A dated lookup already has an effective day and a topic. A second date
// or a location in the body is an additional clue, not a new effective day.
export function datedCue(text: string, topic: string, day: string, raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.length < 10 ||
    raw.length > 78 ||
    businessId.test(raw) ||
    !/[？?]$/u.test(raw) ||
    /[\n\r]|当天|当日|生效|起效|记录日期|前置条件|依赖|上游|其他用户|帮我(?:发|改|取消|删除)/u.test(
      raw,
    )
  )
    return;
  const digits = new Set(text.normalize("NFKC").match(/\d+/gu));
  const q = normalize(raw);
  const body = normalize(text);
  if (q.match(/\d+/gu)?.some((v) => !digits.has(v)) || body.includes(q)) return;
  for (let i = 0; i + 11 <= q.length; i++) if (body.includes(q.slice(i, i + 11))) return;
  const detail = new Set<string>();
  for (const word of q.replaceAll(normalize(topic), " ").match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 0; i + 1 < word.length; i++) {
      const unit = word.slice(i, i + 2);
      if (body.includes(unit)) detail.add(unit);
    }
  }
  if (detail.size < 2) return;
  return day + " 当天关于" + topic + "的记录，" + raw.trim();
}
