import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import http from "node:http";
import { test } from "node:test";
import type { Store } from "../apps/server/src/db.ts";
import { AppError } from "../apps/server/src/errors.ts";
import { boundedCandidates } from "../apps/server/src/pg-lookup.ts";
import { suggest } from "../apps/server/src/suggest.ts";

function scope(revision: number, errors: string[]) {
  const collected: string[] = [];
  const outside: string[] = [];
  const inside: string[][] = [];
  function run<T>(sql: string) {
    if (sql.includes(" AS ok")) return { rows: [{ ok: true }] as T[] };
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

test("large topic lookups plan the posting intersection independently of LIMIT", async () => {
  const text = "请把读书会相关的记录列出来";
  for (const mode of ["display", "retrieval"] as const) {
    for (const revision of [99999, 100000, 1000000]) {
      const f = scope(revision, []);
      const page = await boundedCandidates(
        f.db,
        "u",
        "a",
        text,
        undefined,
        async () => text,
        {},
        mode,
      );
      assert.equal(page.constraints.topic, "读书会");
      assert.equal(f.collected.length, 1);
      const sql = f.collected[0];
      assert(sql.includes("p.owner=$1 AND p.agent_id=$2 AND p.usable"));
      assert(sql.includes("LIMIT 96"));
      assert(!sql.includes("读书会"));
      assert.equal(/p\.search_terms @> \(SELECT \$\d+::text\[\]\)/.test(sql), revision >= 100000);
      if (revision >= 100000) assert.equal(f.inside[0][0], "SET LOCAL statement_timeout='3500ms'");
    }
  }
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

test("a cancelled vector phase cannot start a second large candidate read", async (t) => {
  // Inject at the embedding boundary to exercise the complete error path
  // without making any HTTP calls or using a live database.
  let code = "57014";
  t.mock.method(http, "request", () => {
    throw Object.assign(new Error("private cause"), { code });
  });
  const lookup = async (audience: "retrieval" | "display", limit = 1000000) => {
    const f = scope(limit, []);
    const r = await boundedCandidates(
      f.db,
      "test",
      "default",
      q,
      "http://127.0.0.1:1",
      async () => q,
      {},
      audience,
    );
    assert.equal(r.found, null);
    return { reads: f.collected.length, cancelled: r.cancelled };
  };
  assert.deepEqual(await lookup("retrieval"), { reads: 0, cancelled: true });
  assert.deepEqual(await lookup("display"), { reads: 1, cancelled: false });
  assert.deepEqual(await lookup("retrieval", 99999), { reads: 1, cancelled: false });
  code = "ECONNRESET";
  assert.deepEqual(await lookup("retrieval"), { reads: 1, cancelled: false });
});

test("cancelled lookups mark actions paused without asserting a missing quotation", async (t) => {
  for (const [k, v] of Object.entries({
    MYMUSE_RETRIEVAL_BACKEND: "pgvector",
    MYMUSE_PG_BOUNDED: "on",
    MYMUSE_RETRIEVAL_DISABLED: "false",
  })) {
    const previous = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (previous === undefined) delete process.env[k];
      else process.env[k] = previous;
    });
  }
  t.mock.method(http, "request", () => {
    throw Object.assign(new Error("untrusted cause"), { code: "57014" });
  });
  for (const text of [q, "查找「会务准备材料全部齐全」相关的记录。"]) {
    const f = scope(1000000, []);
    const s = await suggest(f.db, "test", { text }, "http://127.0.0.1:1");
    assert.equal(s.retrieval?.actionsPaused, true);
    assert.equal(s.retrieval?.reason, "vector_cancelled");
    assert.equal(s.retrieval?.degraded, true);
    assert.equal(s.retrieval?.incomplete, true);
    assert.equal(s.literalStatus, undefined);
    assert.deepEqual(s.related, []);
    assert.deepEqual(s.conflicts, []);
    assert.deepEqual(s.affected, []);
    assert.equal(f.collected.length, 0);
    assert(!JSON.stringify(s).includes("untrusted cause"));
  }
});
