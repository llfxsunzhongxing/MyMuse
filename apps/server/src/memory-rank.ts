// A singleton is just a row number. Longer posting lists store their used
// length in slot zero. Bound allocated slots, including unused capacity.
type Postings = Map<string, number | Uint32Array>;
export function prepareTerms(rows: { label: string }[]) {
  const index: Postings = new Map();
  let slots = 0;
  for (const [i, row] of rows.entries()) {
    for (const t of tokens(row.label)) {
      const ids = index.get(t);
      if (ids === undefined) {
        if (index.size >= 300000) return undefined;
        index.set(t, i);
      } else if (typeof ids === "number") {
        slots += 4;
        if (slots > 16000000) return undefined;
        index.set(t, Uint32Array.of(2, ids, i, 0));
      } else if (ids[0] + 1 < ids.length) {
        ids[++ids[0]] = i;
      } else {
        slots += ids.length;
        if (slots > 16000000) return undefined;
        const grown = new Uint32Array(ids.length * 2);
        grown.set(ids);
        grown[++grown[0]] = i;
        index.set(t, grown);
      }
    }
  }
  return index;
}
// Document frequencies are computed only over the caller's current, scoped snapshot.
// Weight distinctive terms before the bounded sidecar rerank.
function tokens(value: string) {
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/([a-z])[-_ ]+(?=\d)/g, "$1")
    .replace(/公共汽车|公交车|巴士/g, "公交")
    .replace(/芫荽/g, "香菜")
    .replace(/电邮|电子邮件地址/g, "邮箱")
    .replace(/发货地点|邮寄地址/g, "收货地址")
    .replace(/计程车|的士/g, "出租车");
  const terms = new Set<string>();
  for (const [part] of normalized.matchAll(/[\p{Script=Han}]+|[a-z\d]+/gu)) {
    if (/^[a-z\d]/.test(part)) {
      terms.add(part);
      continue;
    }
    for (let i = 1; i < part.length; i++) terms.add(part.slice(i - 1, i + 1));
  }
  return terms;
}
export function rankLocal<T extends { label: string; score: number }>(
  query: string,
  rows: T[],
  index?: Postings,
  expanded = false,
) {
  const wanted = tokens(query);
  if (!wanted.size || !rows.length) return;
  if (index) {
    // Accumulate directly into row scores, without allocating per-row match arrays.
    const sums = new Float64Array(rows.length);
    const distinct = expanded ? new Uint8Array(rows.length) : undefined;
    const identifiers = new Uint8Array(rows.length);
    let total = 0;
    for (const term of wanted) {
      const ids = index.get(term);
      if (ids === undefined) continue;
      const count = typeof ids === "number" ? 1 : ids[0];
      const weight = (1 + Math.log((rows.length + 1) / count)) ** 2;
      total += weight;
      const identifier = /^(?=.*[a-z])(?=.*\d)[a-z\d]{4,}$/.test(term);
      for (let j = 1; j <= count; j++) {
        const i = typeof ids === "number" ? ids : ids[j];
        sums[i] += weight;
        if (distinct && count <= Math.sqrt(rows.length)) distinct[i] = 1;
        if (identifier) identifiers[i] = 1;
      }
    }
    const mailbox = /邮箱|收件人|电邮/.test(query);
    rows.forEach((row, i) => {
      row.score += identifiers[i];
      if (distinct?.[i]) row.score += 0.5;
      row.score += sums[i] / (total || 1);
      if (mailbox && /邮箱|邮件地址/.test(row.label) && row.label.includes("@")) row.score += 1;
    });
    return;
  }
  const df = new Map<string, number>();
  const matches = rows.map(({ label }) => {
    const hit = Array.from(tokens(label)).filter((t) => wanted.has(t));
    for (const t of hit) df.set(t, (df.get(t) ?? 0) + 1);
    return hit;
  });
  const weights = new Map(
    Array.from(df, ([t, n]) => [t, (1 + Math.log((rows.length + 1) / n)) ** 2]),
  );
  const total = Array.from(weights.values()).reduce((a, b) => a + b, 0) || 1;
  rows.forEach((row, i) => {
    if (expanded && matches[i].some((t) => (df.get(t) ?? Infinity) <= Math.sqrt(rows.length)))
      row.score += 0.5;
    if (matches[i].some((t) => /^(?=.*[a-z])(?=.*\d)[a-z\d]{4,}$/.test(t))) row.score += 1;
    row.score += matches[i].reduce((a, t) => a + (weights.get(t) ?? 0), 0) / total;
    if (
      /邮箱|收件人|电邮/.test(query) &&
      /邮箱|邮件地址/.test(row.label) &&
      row.label.includes("@")
    )
      row.score += 1;
  });
}

// Literal lookup is opt-in through quoted text and a retrieval verb. A
// correction or policy change must still consider all conflicting facts.
export function literalLookup(query: string) {
  const quotes = [...query.matchAll(/「([^」]+)」|“([^”]+)”|"([^"]+)"/gu)];
  if (quotes.length !== 1) return;
  const intent = query.replace(quotes[0][0], "");
  if (
    !/查找|查询|找一下|找出|对应.{0,6}记录|原文|检索/u.test(intent) ||
    /取消|变更|改成|改为|停用|失效|禁止|作废|不能|不可|不要|撤回|删除|修改|更新/u.test(intent)
  )
    return;
  const normalize = (v: string) => v.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  const phrase = normalize(quotes[0][1] ?? quotes[0][2] ?? quotes[0][3]).trim();
  if (Array.from(phrase).length < 8) return;
  return (text: string) => normalize(text).includes(phrase);
}

// Stable descending traversal. Stop as soon as enough distinct families
// have been selected, without sorting or normalizing the entire snapshot.
export function* denseOrder(scores: number[]) {
  const heap = new Uint32Array(scores.length);
  let n = 0;
  for (let i = 0; i < scores.length; i++) if (scores[i] >= 0.3) heap[n++] = i;
  const higher = (a: number, b: number) =>
    scores[a] > scores[b] || (scores[a] === scores[b] && a < b);
  function sink(i: number) {
    const item = heap[i];
    while (i * 2 + 1 < n) {
      let child = i * 2 + 1;
      if (child + 1 < n && higher(heap[child + 1], heap[child])) child++;
      if (!higher(heap[child], item)) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = item;
  }
  for (let i = (n >> 1) - 1; i >= 0; i--) sink(i);
  while (n) {
    yield heap[0];
    heap[0] = heap[--n];
    if (n) sink(0);
  }
}
