// Offline operator command for synthetic capacity databases only. Build and
// publish deliberately use separate invocations. --from prevents stale plans.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { createStore } from "../../apps/server/src/db.ts";
import { boundedMode, installCoverage } from "../../apps/server/src/pg-bounded.ts";
import {
  beginCopy,
  cancelCopy,
  copyPage,
  publishCopy,
  retirePage,
  servingGeneration,
} from "../../apps/server/src/pg-generation.ts";
import { databaseUrl } from "./pg-sandbox.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  strict: true,
  options: {
    from: { type: "string" },
    to: { type: "string" },
    pages: { type: "string", default: "100" },
    pageSize: { type: "string", default: "256" },
  },
});
const [operation] = positionals;
assert(
  positionals.length === 1 &&
    ["build", "publish", "cancel", "retire", "status"].includes(operation),
);
assert(boundedMode() === "on");
const from = Number(values.from),
  to = Number(values.to),
  pages = Number(values.pages),
  size = Number(values.pageSize);
assert(
  [from, to, pages, size].every((n) => Number.isSafeInteger(n) && n > 0) &&
    pages <= 10000 &&
    size <= 2048,
);
assert(from !== to);
const owner = "local-user",
  agent = "default";
const began = performance.now();
const log = (data: Record<string, unknown>) =>
  console.log(
    JSON.stringify({ operation, from, to, ms: Math.round(performance.now() - began), ...data }),
  );
const db = await createStore({ databaseUrl });
try {
  await installCoverage(db);
  const { rows } = await db.query<{ model: string }>(
    `SELECT DISTINCT vector_model AS model FROM memory_projection
    WHERE owner=$1 AND agent_id=$2 AND usable AND vector_model IS NOT NULL LIMIT 2`,
    [owner, agent],
  );
  assert(rows.length === 1, "Expected one serving model");
  const model = rows[0].model;
  const target = { owner, agent, model, generation: to, previous: from };
  const current = () => servingGeneration(db, owner, agent, model);
  assert.equal(await current(), from, "Active generation changed");
  switch (operation) {
    case "build": {
      const initial = await beginCopy(db, target);
      assert.equal(Number(initial.source), from);
      let copied = 0;
      log({
        stage: "open",
        model,
        cursor: initial.cursor_revision,
        revision: initial.initial_revision,
      });
      for (let i = 1; i <= pages; i++) {
        const result = await copyPage(db, target, size);
        copied += result.copied;
        if (i % 25 === 0 || i === pages || result.ready)
          log({ stage: "page", pages: i, totalCopied: copied, ...result });
        if (result.ready) break;
      }
      break;
    }
    case "publish": {
      const result = await publishCopy(db, target);
      assert.equal(result.previous, from);
      assert.equal(result.active, to);
      log({ stage: "switched", ...result });
      break;
    }
    case "cancel":
      log({ stage: "cancelled", ...(await cancelCopy(db, target)) });
      break;
    case "retire": {
      let removed = 0;
      for (let i = 1; i <= pages; i++) {
        const result = await retirePage(db, target, size);
        removed += result.removed;
        if (result.done || i === pages) {
          log({ stage: "retired", pages: i, removed, done: result.done });
          break;
        }
      }
      break;
    }
  }
  const counts = await db.query(
    `SELECT generation,count(*)::int AS chunks,count(distinct fact_key)::int AS facts
    FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND model_fingerprint=$3
    GROUP BY generation ORDER BY generation`,
    [owner, agent, model],
  );
  log({ stage: "end", active: await current(), counts: counts.rows });
} finally {
  await db.close();
}
