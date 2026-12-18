import type { Store } from "./db.ts";

// A sample means both sweeps returned. Delivery outcomes are counted separately.
export async function recordDailySweep(db: Store, now = Date.now()) {
  const slot = Math.floor(now / 300_000);
  const start =
    (await db.insertIfAbsent("system", "daily-start", { id: "v1", slot })) ??
    (await db.get<{ slot: number }>("system", "daily-start", "v1"));
  if (!start || slot < start.slot || slot >= start.slot + 7 * 288) return;
  await db.insertIfAbsent("system", "daily-sweep", { id: String(slot), slot });
}
