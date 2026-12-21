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
type RevisionRow = { label: string; revision: number };
type BaseTerms = { index: Postings; positions: Map<number, number>; created: number };
export type RevisionTerms = { base: BaseTerms; get: Postings["get"] };
// Reuse immutable postings across short validated suffixes. Translate hits to
// current authorized row positions before computing document frequencies.
export function revisionTerms(rows: RevisionRow[], base?: BaseTerms): RevisionTerms | undefined {
  if (
    base &&
    performance.now() - base.created < 30000 &&
    Math.abs(base.positions.size - rows.length) <= 256
  ) {
    const remap = new Int32Array(base.positions.size).fill(-1);
    const additions: RevisionRow[] = [];
    const positions: number[] = [];
    for (const [i, r] of rows.entries()) {
      const old = base.positions.get(r.revision);
      if (old !== undefined) remap[old] = i;
      else {
        additions.push(r);
        positions.push(i);
        if (additions.length > 256) break;
      }
    }
    if (additions.length <= 256) {
      const delta = prepareTerms(additions);
      if (delta)
        return {
          base,
          get(term) {
            const old = base.index.get(term),
              fresh = delta.get(term);
            const size = (ids: number | Uint32Array | undefined) =>
              typeof ids === "number" ? 1 : (ids?.[0] ?? 0);
            const result = new Uint32Array(1 + size(old) + size(fresh));
            const append = (
              ids: number | Uint32Array | undefined,
              positions: ArrayLike<number>,
            ) => {
              if (ids === undefined) return;
              const n = size(ids);
              for (let j = 1; j <= n; j++) {
                const mapped = positions[typeof ids === "number" ? ids : ids[j]];
                if (mapped >= 0) result[++result[0]] = mapped;
              }
            };
            append(old, remap);
            append(fresh, positions);
            return result[0] ? result : undefined;
          },
        };
    }
  }
  const index = prepareTerms(rows);
  if (!index) return;
  return {
    base: {
      index,
      positions: new Map(rows.map((r, i) => [r.revision, i])),
      created: performance.now(),
    },
    get: (term) => index.get(term),
  };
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
// Expand only for ranking. No inference about availability or exact dates.
export function weekdayAliases(text: string) {
  const names = new Set<string>();
  if (/周末|双休/.test(text)) {
    names.add("六");
    names.add("日");
  }
  for (const match of text.matchAll(/(?:星期|礼拜|周)([一二三四五六日天])/g))
    names.add(match[1] === "天" ? "日" : match[1]);
  return [...names].flatMap((day) =>
    day === "日"
      ? ["周日", "星期日", "星期天", "礼拜日", "礼拜天"]
      : ["周" + day, "星期" + day, "礼拜" + day],
  );
}

// Reciprocal-rank fusion. Preserve both recall lanes and use only the
// original question for the independent lexical tie-breaker.
export function expandedOrder<T extends { label: string }>(top: T[], concise: T[], text: string) {
  const literal = top.map((row, index) => ({ label: row.label, index, score: 0 }));
  rankLocal([text, ...weekdayAliases(text), ...relationAliases(text)].join(" "), literal);
  const weights = literal.map(({ index }) => {
    const position = concise.indexOf(top[index]);
    return 1 / (5 + index) + (position < 0 ? 0 : 1 / (2 + position));
  });
  literal.sort((a, b) => b.score - a.score);
  for (const [rank, item] of literal.entries()) {
    if (item.score > 0) weights[item.index] += 1 / (4 + rank);
  }
  return weights.map((_, i) => i).sort((a, b) => weights[b] - weights[a]);
}

export function relationAliases(text: string) {
  return [
    ["爷爷", "祖父"],
    ["奶奶", "祖母"],
    ["外婆", "姥姥", "外祖母"],
    ["外公", "姥爷", "外祖父"],
    ["妈妈", "我妈", "母亲"],
    ["爸爸", "我爸", "父亲"],
  ]
    .filter((group) =>
      group.some((word) => {
        const source = word === "祖父" || word === "祖母" ? text.replace(/外祖[父母]/g, " ") : text;
        return source.includes(word);
      }),
    )
    .flat();
}

export function rankLocal<T extends { label: string; score: number }>(
  query: string,
  rows: T[],
  index?: Pick<Postings, "get">,
  expanded = false,
  density?: Float64Array,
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
      // Use linear IDF for coverage. Squaring it here rewards a single
      // incidental rare word more than several topical matches.
      const idf = Math.sqrt(weight);
      total += weight;
      const identifier = /^(?=.*[a-z])(?=.*\d)[a-z\d]{4,}$/.test(term);
      for (let j = 1; j <= count; j++) {
        const i = typeof ids === "number" ? ids : ids[j];
        sums[i] += weight;
        if (density) density[i] += idf;
        if (distinct && count <= Math.sqrt(rows.length)) distinct[i] = 1;
        if (identifier) identifiers[i] = 1;
      }
    }
    const mailbox = /邮箱|收件人|电邮/.test(query);
    rows.forEach((row, i) => {
      row.score += identifiers[i];
      if (distinct?.[i]) row.score += 0.5;
      row.score += sums[i] / (total || 1);
      if (density) density[i] /= Math.max(16, row.label.length);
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
    const sum = matches[i].reduce((a, t) => a + (weights.get(t) ?? 0), 0);
    row.score += sum / total;
    if (density)
      density[i] =
        matches[i].reduce((a, t) => a + Math.sqrt(weights.get(t) ?? 0), 0) /
        Math.max(16, row.label.length);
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
export function* denseOrder(scores: ArrayLike<number>, minimum = 0.3) {
  const heap = new Uint32Array(scores.length);
  let n = 0;
  for (let i = 0; i < scores.length; i++) if (scores[i] >= minimum) heap[n++] = i;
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
