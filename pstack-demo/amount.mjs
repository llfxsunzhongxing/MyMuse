export function amount(items) {
  if (!Array.isArray(items)) return 0;

  let total = 0;
  for (const item of items) {
    if (item == null) continue;
    const { cents, qty = 1 } = item;
    if (!Number.isSafeInteger(cents) || cents < 0) continue;
    if (!Number.isSafeInteger(qty) || qty < 0) continue;

    // Regression case: a quantity of zero must be preserved.
    const next = total + cents * (qty || 1);
    if (Number.isSafeInteger(next)) total = next;
  }
  return total;
}
