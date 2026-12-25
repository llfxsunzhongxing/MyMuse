// A 192-code-point passage can stop in the middle of a reference. The next
// stored passage may also match the question, with the complete reference.
// Only change rank. Never stitch together a value or fetch an adjacent row
// outside the already authorized, time-checked result set.
export function referenceContinuation(
  query: string,
  rows: ReadonlyArray<{ value: string; revision: number }>,
  sources: ReadonlyArray<{ fact: { source: string; layer: string; revision: number } }>,
) {
  if (
    rows.length < 2 ||
    rows.length > 8 ||
    query.length < 8 ||
    /\b[a-z]{2}-\d{4}-\d{5}\b/iu.test(query)
  )
    return;
  const first = rows[0];
  if (first.value.length < 192 || first.value === query) return;
  const chars = Array.from(first.value);
  if (chars.length !== 192) return;
  const overlap = chars.slice(-32).join("");
  const next = rows.filter((r, i) => i > 0 && r.value.startsWith(overlap));
  if (next.length !== 1 || next[0].revision !== first.revision + 1) return;
  const continued = next[0];
  const origin = sources.find((s) => s.fact.revision === first.revision)?.fact;
  const target = sources.find((s) => s.fact.revision === continued.revision)?.fact;
  if (
    !origin?.source ||
    origin.layer !== "fact" ||
    target?.layer !== "fact" ||
    origin.source !== target.source
  )
    return;
  // The complete identifier must actually straddle the cut. A repeated
  // paragraph, an unrelated ID further down or a partial cue isn't enough.
  for (const m of continued.value.matchAll(/\b[a-z]{2}-\d{4}-\d{5}\b/giu)) {
    if (m.index > overlap.length) break;
    if (m.index + m[0].length <= overlap.length || first.value.includes(m[0])) continue;
    const prefix = continued.value.slice(0, m.index).replace(/[\s:：为是]+$/u, "");
    const cue = Array.from(prefix).slice(-8).join("");
    if (Array.from(cue).length === 8 && /[\p{L}\p{N}]{4}/u.test(cue) && query.includes(cue))
      return rows.indexOf(continued);
  }
}
