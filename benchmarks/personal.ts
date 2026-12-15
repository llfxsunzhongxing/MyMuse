/** Synthetic database invariant checks, not STALE or a language-model evaluation. */
import assert from "node:assert/strict";
import { createStore } from "../apps/server/src/db.ts";
import { remember, snapshot, usable } from "../apps/server/src/personal.ts";
import { suggest } from "../apps/server/src/suggest.ts";

process.env.MYMUSE_EMBEDDED_DB = "true";
const db = await createStore();
const counts: Record<string, number> = {};
let checks = 0;
const check = (v: unknown, w: unknown) => {
  assert.deepEqual(v, w);
  checks++;
};
try {
  for (let i = 0; i < 400; i++) {
    const owner = "fixture-" + i;
    const kind = [
      "correction",
      "temporary",
      "retraction",
      "cascade",
      "veto",
      "independent",
      "scheduled",
      "agent",
      "hint",
      "concurrent",
    ][i % 10];
    const day = (offset: number) => new Date(Date.UTC(2025, 0, i + 1 + offset)).toISOString();
    const amount = String(1200 + 17 * i);
    const original = { expected: 0, from: day(0), key: "通勤", value: "骑车" + amount };
    const first = await remember(db, owner, original);
    const read = async (offset: number, known?: string, agent = "default") =>
      (await snapshot(db, owner, agent, day(offset), known)).facts
        .filter(usable)
        .map((f) => f.value);
    const updated = { ...original, expected: 1, from: day(2), value: "步行" };
    check(await read(0), [original.value]);
    switch (kind) {
      case "correction":
        await remember(db, owner, updated);
        check(await read(3), ["步行"]);
        check(await read(3, first.known), [original.value]);
        break;
      case "temporary":
        await remember(db, owner, { ...updated, until: day(4) });
        check(await read(3), ["步行"]);
        check(await read(4), [original.value]);
        break;
      case "retraction":
        await remember(db, owner, { ...updated, status: "retracted" });
        check(await read(1), [original.value]);
        check(await read(2), []);
        break;
      case "cascade":
        await remember(db, owner, { ...updated, key: "计划", depends: ["通勤"] });
        await remember(db, owner, { ...updated, expected: 2, key: "路线", depends: ["计划"] });
        check((await read(2)).length, 3);
        await remember(db, owner, { ...updated, expected: 3 });
        check(await read(2), ["步行"]);
        break;
      case "veto":
        await remember(db, owner, { ...updated, key: "腿伤", until: day(5), suspends: ["通勤"] });
        check(await read(2), ["步行"]);
        check(await read(5), [original.value]);
        break;
      case "independent":
        await remember(db, owner, { ...updated, key: "地址" });
        check((await read(3)).length, 2);
        check(await read(1), [original.value]);
        break;
      case "scheduled":
        await remember(db, owner, { ...updated, from: day(90) });
        check(await read(89), [original.value]);
        check(await read(90), ["步行"]);
        break;
      case "agent":
        await remember(db, owner, { ...original, agentId: "other", value: "私有" });
        check(await read(2, undefined, "other"), ["私有"]);
        check(await read(2), [original.value]);
        break;
      case "hint":
        check((await suggest(db, owner, { text: "腿受伤了，休息" + i + "天" })).conflicts, [
          "通勤",
        ]);
        check(await read(1), [original.value]);
        break;
      case "concurrent": {
        const race = await Promise.allSettled([
          remember(db, owner, updated),
          remember(db, owner, updated),
        ]);
        check(race.filter((r) => r.status === "fulfilled").length, 1);
        check(await read(3), ["步行"]);
        break;
      }
    }
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  console.log(
    JSON.stringify({
      fixture: "personal-invariants-v1",
      templates: 10,
      scenarios: 400,
      checks,
      counts,
    }),
  );
} finally {
  await db.close();
}
