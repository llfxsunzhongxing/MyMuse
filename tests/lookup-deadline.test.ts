import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { boundedCandidates } from "../apps/server/src/pg-lookup.ts";

function scope(revision: number, errors: string[]) {
  const collected: string[] = [];
  const outside: string[] = [];
  const inside: string[][] = [];
  function run<T>(sql: string) {
    if (sql.includes("AS visible,"))
      return {
        rows: [
          { revision, visible: true, due: false, instant: "2026-12-01T00:00:00Z", boundary: null },
        ] as T[],
      };
    if (sql.includes("hits AS MATERIALIZED")) {
      collected.push(sql);
      const code = errors.shift();
      if (code) throw Object.assign(new Error("deliberate"), { code });
    }
    return { rows: [] as T[] };
  }
  const db = {
    supportsTransaction: true,
    async query<T>(sql: string) {
      outside.push(sql);
      return run<T>(sql);
    },
    async transaction<T>(fn: (tx: Store) => Promise<T>) {
      const commands: string[] = [];
      inside.push(commands);
      return fn({
        async query<R>(sql: string) {
          commands.push(sql);
          return run<R>(sql);
        },
      } as Store);
    },
  } as Store;
  return { db, collected, inside, outside };
}
const q = "我上周提交的2026-09-07预算报销有回执吗？";
test("a large degraded suggestion caps candidate SQL without another heavy numeric probe", async () => {
  const f = scope(1000000, []);
  const batch = await boundedCandidates(f.db, "u", "a", q, undefined, async () => q);
  assert.equal(batch.found, null);
  assert.equal(f.inside.length, 1);
  assert.equal(f.collected.length, 1);
  assert.deepEqual(f.inside[0].slice(0, 3), [
    "SET LOCAL statement_timeout='3500ms'",
    "SET LOCAL enable_seqscan=off",
    "SET LOCAL jit=off",
  ]);
  assert(!f.collected[0].includes("LIMIT 768"));
  assert(!f.outside.includes(f.collected[0]));
  const small = scope(99999, []);
  await boundedCandidates(small.db, "u", "a", q, undefined, async () => q);
  assert.equal(small.inside.length, 0);
  assert.equal(small.collected.length, 1);
});

test("cancelled ordinary candidates return a safe 503 with no display retry", async () => {
  const f = scope(100000, ["57014"]);
  let called = 0;
  await assert.rejects(
    boundedCandidates(
      f.db,
      "u",
      "a",
      q,
      undefined,
      async () => q,
      {},
      "retrieval",
      () => {
        called++;
        return true;
      },
    ),
    (e) => e instanceof AppError && e.status === 503 && !e.message.includes("deliberate"),
  );
  assert.equal(called, 0);
  assert.equal(f.collected.length, 1);
  const broken = scope(100000, ["42P01"]);
  await assert.rejects(
    boundedCandidates(broken.db, "u", "a", q, undefined, async () => q),
    { code: "42P01" },
  );
});

test("timing reports include failed attempts without the query, user or error", async (t) => {
  const f = scope(100000, ["57014"]);
  const events: unknown[] = [];
  const observer = (item: unknown) => {
    events.push(item);
  };
  const timings = channel("mymuse.memory.lookup");
  timings.subscribe(observer);
  t.after(() => {
    timings.unsubscribe(observer);
  });
  await assert.rejects(
    boundedCandidates(f.db, "private-owner", "private-agent", q, undefined, async () => q),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((x) => {
      const e = x as { phase: string; outcome: string; elapsedMs: number };
      assert.deepEqual(Object.keys(e).sort(), ["elapsedMs", "outcome", "phase"]);
      assert(Number.isFinite(e.elapsedMs) && e.elapsedMs >= 0);
      return e.phase + "/" + e.outcome;
    }),
    ["visibility/ok", "retired/ok", "candidates/cancelled"],
  );
  assert(!/private|deliberate|预算|select|57014/i.test(JSON.stringify(events)));
});

test("a display retry still requires a new 3500 ms transaction", async () => {
  const f = scope(100000, ["57014"]);
  const result = await boundedCandidates(
    f.db,
    "u",
    "a",
    q,
    undefined,
    async () => q,
    {},
    "display",
    (stage) => stage === "candidates",
  );
  assert.deepEqual(result.state.facts, []);
  assert.equal(f.inside.length, 2);
  assert(f.inside.every((cmds) => cmds[0] === "SET LOCAL statement_timeout='3500ms'"));
});
