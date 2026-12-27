// Optional diagnosis of abstentions in the date panel. Runs only AFTER scoring.
// The ordinary suggestion gets no labels or disambiguating code. For the
// follow-up, try every independently verified code, plus an absent code.
import assert from "node:assert/strict";
import type { Store } from "../../apps/server/src/db.ts";
import { boundedReadReply } from "../../apps/server/src/engine/bounded-read.ts";
import type { Fact } from "../../apps/server/src/personal.ts";

export type ReviewInput = {
  text: string;
  day: string;
  key: string;
  topic: string;
  quote: string;
  offered: string[];
};

export async function reviewDateAbstentions(
  db: Store,
  owner: string,
  agentId: string,
  url: string,
  held: ReviewInput[],
) {
  const absent = "ZZ-2099-99999";
  const missing = await db.query(
    `SELECT 1 FROM personal_events WHERE owner=$1 AND agent_id=$2
      AND data ? 'businessId' AND lower(data->>'businessId')=lower($3) LIMIT 1`,
    [owner, agentId, absent],
  );
  assert.equal(missing.rows.length, 0);
  const proof = { held: held.length, multiple: 0, offered: 0, chosen: 0, absentRejected: 0 };
  const opening = (value: string) =>
    value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  for (const item of held) {
    // Scan the whole date, without an ANN, lexical or result-size limit.
    const { rows } = await db.query<{ data: Fact }>(
      `SELECT e.data FROM memory_projection p JOIN personal_events e
        ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.fact_key=e.fact_key AND p.revision=e.revision
        WHERE p.owner=$1 AND p.agent_id=$2 AND p.usable AND NOT p.stale AND p.status='active'
          AND p.valid_from>=$3::timestamptz AND p.valid_from<$3::timestamptz+interval '24 hours'
          AND e.valid_time @> statement_timestamp() AND NOT EXISTS(
            SELECT 1 FROM personal_events n WHERE n.owner=e.owner AND n.agent_id=e.agent_id
              AND n.fact_key=e.fact_key AND n.revision>e.revision AND n.valid_time @> statement_timestamp())`,
      [owner, agentId, item.day + "T00:00:00Z"],
    );
    const options = rows
      .map(({ data: f }) => f)
      .filter(
        (f) =>
          f.layer === "fact" &&
          f.key.split(":")[1] === item.topic &&
          opening(f.value).startsWith(opening(item.quote)),
      );
    assert(
      options.some((f) => f.key === item.key),
      "The labeled source is no longer present",
    );
    if (options.length < 2) continue;
    proof.multiple++;
    assert.equal(new Set(options.map((f) => f.businessId)).size, options.length);
    assert(
      options.every((f) => item.offered.includes(f.key)),
      "Missing ambiguous candidate",
    );
    const initial = await boundedReadReply(db, owner, agentId, item.text, url, {
      filters: {},
      offer: () => {},
    });
    assert(
      initial.includes("补充编号") && !initial.includes("（版本 "),
      "Expected a safe follow-up",
    );
    proof.offered++;
    const follow = (businessId: string) =>
      boundedReadReply(db, owner, agentId, item.text, url, { filters: { businessId } });
    for (const choice of options) {
      assert(choice.businessId);
      const shown = await follow(choice.businessId);
      assert(shown.includes(choice.key + "（版本 " + choice.revision + "）\n" + choice.value));
      assert.equal(shown.split("（版本 ").length, 2, "Unexpected extra choice");
      proof.chosen++;
    }
    const refused = await follow(absent);
    assert(refused.includes("没有足够的当前依据") && !refused.includes("（版本 "));
    proof.absentRejected++;
  }
  return proof;
}
