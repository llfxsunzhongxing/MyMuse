// Bound the optional inverted index. On high-entropy corpora use the streaming path.
export function prepareTerms(rows: { label: string }[]) {
  const index = new Map<string, number[]>();
  let count = 0;
  for (const [i, row] of rows.entries()) {
    for (const t of tokens(row.label)) {
      if (++count > 2000000 || index.size > 300000) return undefined;
      const ids = index.get(t);
      if (ids) ids.push(i);
      else index.set(t, [i]);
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
  index?: Map<string, number[]>,
) {
  const wanted = tokens(query);
  if (!wanted.size || !rows.length) return;
  const df = new Map<string, number>();
  const matches: string[][] = index
    ? Array.from({ length: rows.length }, () => [])
    : rows.map(({ label }) => {
        const hit = Array.from(tokens(label)).filter((t) => wanted.has(t));
        for (const t of hit) df.set(t, (df.get(t) ?? 0) + 1);
        return hit;
      });
  if (index)
    for (const term of wanted) {
      const ids = index.get(term);
      if (ids) {
        df.set(term, ids.length);
        for (const i of ids) matches[i].push(term);
      }
    }
  const weights = new Map(
    Array.from(df, ([t, n]) => [t, (1 + Math.log((rows.length + 1) / n)) ** 2]),
  );
  const total = Array.from(weights.values()).reduce((a, b) => a + b, 0) || 1;
  rows.forEach((row, i) => {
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
