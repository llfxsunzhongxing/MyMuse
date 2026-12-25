export function labels(input) {
  if (!Array.isArray(input)) return [];

  const result = [];
  const seen = new Set();

  for (const value of input) {
    if (typeof value !== 'string') continue;

    const label = value.trim().toLowerCase();
    if (label === '' || seen.has(label)) continue;

    seen.add(label);
    result.push(label);
  }

  return result;
}
