// Only for live, read-only suggestions. Never pass this partial view to
// the mutation, conflict, historical or action-authorisation paths.
import { channel } from "node:diagnostics_channel";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { loadRetiredPolicy } from "./memory-projection.ts";
import { interiorTerms, literalLookup, tokens } from "./memory-rank.ts";
import type { Fact } from "./personal.ts";
import { directTerms, valueTerm } from "./pg-bounded.ts";
import { type DisplayRetry, exactKeyCoverage, pgSearch } from "./pg-memory.ts";

import { type ReadFilters, readConstraints } from "./read-constraints.ts";
import { bodyCues } from "./read-cues.ts";
import { asksForMatches, quoteRelevance, semanticTies, titleWeight } from "./read-order.ts";

export { queryConstraints, requestedBusinessId } from "./read-constraints.ts";

const phases = channel("mymuse.memory.lookup");

type ReadPhase = "visibility" | "vector" | "direct" | "retired" | "candidates";
function measured<T>(phase: ReadPhase, operation: () => Promise<T>) {
  if (!phases.hasSubscribers) return operation();
  const start = performance.now();
  function finish(outcome: "ok" | "cancelled" | "failed") {
    // Never publish text, error messages, labels, identities or row counts.
    phases.publish({ phase, outcome, elapsedMs: performance.now() - start });
  }
  return operation().then(
    (result) => {
      finish("ok");
      return result;
    },
    (error: unknown) => {
      finish((error as { code?: string } | null)?.code === "57014" ? "cancelled" : "failed");
      throw error;
    },
  );
}

type Window = {
  revision: number;
  instant: string;
  boundary: string | null;
  visible: boolean;
  due: boolean;
};
export async function memoryReadCurrent(
  db: Store,
  owner: string,
  agentId: string,
  state: { revision: number; instant?: string; boundary?: string },
) {
  // Callers holding a snapshot without a validity window cannot certify it.
  if (!state.instant) return false;
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT
 coalesce(max(revision),0)=$3 AND statement_timestamp()>=$4::timestamptz
 AND ($5::timestamptz IS NULL OR statement_timestamp()<$5::timestamptz) AS ok
 FROM personal_events WHERE owner=$1 AND agent_id=$2`,
    [owner, agentId, state.revision, state.instant, state.boundary ?? null],
  );
  return rows[0].ok;
}

export async function readWindow(db: Store, owner: string, agentId: string) {
  const {
    rows: [w],
  } = await db.query<Window>(
    `
  SELECT
    coalesce((SELECT max(revision) FROM personal_events WHERE owner=$1 AND agent_id=$2),0) AS revision,
    statement_timestamp()::text AS instant,
    least(
      (SELECT min(lower(valid_time)) FROM personal_events WHERE owner=$1 AND agent_id=$2
        AND lower(valid_time)>statement_timestamp()),
      (SELECT min(upper(valid_time)) FROM personal_events WHERE owner=$1 AND agent_id=$2
        AND upper(valid_time) IS NOT NULL AND upper(valid_time)>statement_timestamp())
    )::text AS boundary,
    EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable) AS visible,
    EXISTS(SELECT 1 FROM memory_bootstrap_state WHERE version=1 AND NOT complete)
      OR EXISTS(SELECT 1 FROM memory_projection_tail JOIN personal_events USING(owner,agent_id,revision)
         WHERE owner=$1 AND agent_id=$2 AND valid_time @> statement_timestamp())
      OR EXISTS(SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND next_boundary<=statement_timestamp())
      OR EXISTS(SELECT 1 FROM memory_outbox WHERE owner=$1 AND agent_id=$2 AND processed_at IS NULL
        AND operation IN ('scheduled','boundary','recheck') AND (attempts>0 OR next_attempt_at<=statement_timestamp())) AS due
  `,
    [owner, agentId],
  );
  return w;
}

// Intersect all literal tokens before limiting. For loose descriptions sample
// multiple spans, then let the common local ranker score the authorized union.
function searchSpans(text: string, phrase = literalLookup(text)?.phrase) {
  // A quoted prefix can end partway through a date, number or identifier.
  // Keep exact substring verification, but do not require a truncated token.
  const raw = [...(phrase ? interiorTerms(phrase) : tokens(text))];
  if (!raw.length) return [];
  const take = Math.min(12, raw.length);
  const distinct =
    raw.length <= take
      ? raw
      : Array.from(
          { length: take },
          (_, i) => raw[Math.round((i * (raw.length - 1)) / (take - 1))],
        );
  return [distinct, ...(phrase || raw.length < 3 ? [] : [raw.slice(0, 3), raw.slice(-3)])];
}

// Dense retrieval and the two edge spans can all miss a record named in the
// middle of a question. Probe a small set of exact keys at clause boundaries.
// Never put wildcards on fact_key or enumerate the caller's vocabulary.
function clauseKeys(text: string) {
  if (!/[?？]|什么|怎么|如何|哪些|吗|呢/u.test(text)) return [];
  const keys = new Set<string>();
  for (const clause of text.split(/[，,。；;？！?!\n]/u, 6)) {
    const start = clause.trimStart();
    const withoutPrompt = start.replace(/^(?:请问|请帮我查一下|帮我查一下|关于)\s*/u, "");
    for (const part of new Set([withoutPrompt, start])) {
      const prefix = part.match(/^\p{Script=Han}{3,18}/u)?.[0];
      if (!prefix) continue;
      const chars = [...prefix];
      for (let n = 3; n <= chars.length; n++) {
        const key = chars.slice(0, n).join("");
        if (key !== text) keys.add(key);
        if (keys.size === 48) return [...keys];
      }
    }
  }
  return [...keys];
}

// Keep a complete dependency group together. With recurring titles the
// effective date and the observation time describe different histories.
// Cover the head and origin of each time axis before filling by recency.
export function orderedRoots(rows: Fact[], topic?: string, evidence?: ReadonlyMap<number, Fact>) {
  const byDate = (a: Fact, b: Fact) =>
    Date.parse(b.from) - Date.parse(a.from) || b.revision - a.revision;
  const byKnown = (a: Fact, b: Fact) =>
    Date.parse(b.known) - Date.parse(a.known) || b.revision - a.revision;
  const title = (k: string) =>
    topic &&
    k
      .normalize("NFKC")
      .toLowerCase()
      .split(/[:._-]/u)
      .includes(topic.toLowerCase())
      ? 1
      : 0;
  const order = new Set<Fact>();
  for (const level of [1, 0]) {
    const sorted = rows.filter((f) => title(f.key) === level).sort(byDate);
    if (!sorted.length) continue;
    const learned = sorted.slice().sort(byKnown);
    // When the user asks for origins AND the current conclusion, an old
    // source can have been attached to a new root. Cover the original
    // evidence, the most recent effective conclusion and the first intake
    // separately. Only compare fully visible and version-matched edges.
    let alternate: Fact | undefined;
    if (evidence) {
      const origins = sorted
        .map((root) => {
          const parents = root.depends.map((d) => evidence.get(d.revision));
          if (!parents.length || parents.some((p, i) => !p || p.key !== root.depends[i].key))
            return undefined;
          return { root, first: Math.min(...parents.map((p) => Date.parse(p!.known))) };
        })
        .filter((p) => p !== undefined)
        .sort((a, b) => a.first - b.first || byDate(a.root, b.root));
      if (origins.length) {
        const source = origins[0].root;
        order.add(source);
        if (topic && origins.length > 4) {
          // The date of an upstream fact and its first registration may
          // disagree after a backfill. Reserve both paths and an early
          // conclusion before filling the other time and topic slots.
          const roots = origins.map((o) => o.root);
          const intake = (r: Fact) => Math.min(...r.depends.map((d) => d.revision));
          order.add(roots.reduce((a, b) => (intake(a) <= intake(b) ? a : b)));
          order.add(roots.reduce((a, b) => (a.revision < b.revision ? a : b)));
          order.add(roots.slice().sort(byDate)[0]);
          const local = roots.find((r) => r.depends.some((d) => title(d.key)));
          if (local) order.add(local);
        }
        // Reused sources can dominate the entire window. Also show an
        // independent origin when the question explicitly asks for lineage.
        const used = new Set(source.depends.map((d) => d.key));
        alternate = origins.find(({ root }) => root.depends.every((d) => !used.has(d.key)))?.root;
      }
    }
    order.add(sorted[0]);
    order.add(learned[learned.length - 1]);
    if (alternate) order.add(alternate);
    // Backfilled items can be recorded after both of these clocks. Expose
    // the original lineage and the latest intake as well as business time.
    if (sorted.length > 4) {
      const byIntake = sorted.slice().sort((a, b) => a.revision - b.revision);
      order.add(byIntake[0]);
      order.add(byIntake[byIntake.length - 1]);
    }
    order.add(sorted[sorted.length - 1]);
    order.add(learned[0]);
    for (const item of sorted) order.add(item);
  }
  return [...order];
}
// Params 1 and 2 are always the authenticated scope. The probe returns
// revision numbers only. Source, visibility, and authorization are rechecked
// by the same candidate join as the independent vector and lexical pools.
export function numericPostings(params: unknown[], cues: NonNullable<ReturnType<typeof bodyCues>>) {
  const pools: string[] = [];
  const words = "$" + params.push(cues.lexical) + "::text[]";
  // Include at most five subject bigrams in the GIN intersection. The
  // remainder only ranks the bounded page; an unselective OR can itself
  // dominate the query. Filter before LIMIT to avoid insertion-order bias.
  const subjects = "$" + params.push(cues.subjects) + "::text[]";
  for (const [index, span] of cues.spans.entries()) {
    const number = "$" + params.push(span) + "::text[]";
    const page = `SELECT revision,search_terms FROM memory_projection
        WHERE owner=$1 AND agent_id=$2 AND usable AND search_terms @> ${number}
          AND search_terms && ${subjects}
        LIMIT 768`;
    const order = `ORDER BY (SELECT count(*) FROM unnest(${words}) AS q(term)
                WHERE q.term=ANY(x.search_terms)) DESC,x.revision DESC LIMIT 96`;
    if (!index && cues.spans.length < 3 && cues.subjects.length >= 3) {
      // A common word can fill the page before a more specific topic is
      // seen. Spend one otherwise unused probe only if this page is full.
      // Keep the original hits for queries with an imperfect paraphrase.
      const focused = "$" + params.push([...span, ...cues.subjects.slice(0, 3)]) + "::text[]";
      pools.push(`(WITH cue_page AS MATERIALIZED (${page})
        (SELECT x.revision FROM cue_page x ${order})
        UNION
        (SELECT revision FROM memory_projection
         WHERE owner=$1 AND agent_id=$2 AND usable AND search_terms @> ${focused}
           AND EXISTS (SELECT 1 FROM cue_page OFFSET 767 LIMIT 1)
         LIMIT 96))`);
    } else {
      pools.push(`(SELECT x.revision FROM (${page}) x ${order})`);
    }
  }
  return pools;
}

export async function boundedCandidates(
  db: Store,
  owner: string,
  agentId: string,
  text: string,
  url: string | undefined,
  expand: () => Promise<string>,
  extra: ReadFilters = {},
  audience: "retrieval" | "display" = "retrieval",
  retry?: DisplayRetry,
) {
  const w = await measured("visibility", () => readWindow(db, owner, agentId));
  const constraints = readConstraints(text, extra);
  const {
    ids: identifiers,
    topic,
    dependencies,
    numbered,
    day,
    businessId,
    literals,
    key,
    issue,
  } = constraints;
  const keyOnly = Boolean(key || issue || identifiers.length || !w.visible || w.due);
  const spans = literals.length
    ? literals.flatMap((l) => searchSpans(text, l.phrase))
    : identifiers.length
      ? []
      : searchSpans(text);
  const query = keyOnly || dependencies || literals.length ? text : await expand();
  // For a complete business ID the old path already discarded every vector
  // candidate. Keep authorization and freshness checks, avoid a useless scan.
  const largeScope = w.revision >= 100000 && db.supportsTransaction;
  let cancelled = false;
  const [found, retired] = await Promise.all([
    url
      ? (keyOnly
          ? measured("direct", () => exactKeyCoverage(db, owner, agentId))
          : measured("vector", () =>
              pgSearch(
                db,
                url,
                owner,
                agentId,
                query,
                undefined,
                audience === "display" ? retry : undefined,
              ),
            )
        ).catch((error: unknown) => {
          // Continuing a broad read after a cancelled database statement
          // can spend a second entire time budget on an already overloaded
          // server. Preserve lexical fallback for an unavailable encoder
          // and leave the separately budgeted display flow unchanged.
          cancelled =
            largeScope &&
            audience === "retrieval" &&
            !keyOnly &&
            (error as { code?: string } | null)?.code === "57014";
          return null;
        })
      : null,
    measured("retired", () => loadRetiredPolicy(db, owner, agentId, w.instant)),
  ]);
  const due = w.due || Boolean(found && "boundary" in found && found.boundary);
  const state = {
    revision: w.revision,
    instant: w.instant,
    boundary: w.boundary ?? undefined,
    facts: [] as Fact[],
    isRetired: retired,
  };
  const priority = new Map<number, number>();
  const dayRank = new Map<number, number>();
  const roots = new Set<number>();
  if (cancelled || due || !w.visible || issue)
    return {
      state,
      cancelled,
      priority,
      dayRank,
      roots,
      constraints,
      ambiguous: Boolean(issue),
      quoteLimited: false,
      found: due && found ? { ...found, incomplete: true } : found,
    };
  const params: unknown[] = [
    owner,
    agentId,
    w.instant,
    key ?? text,
    identifiers.length ? identifiers : [valueTerm(text)],
    key || identifiers.length ? [] : [...(found?.scores.keys() ?? [])],
  ];
  const select = (condition: string, limit: number) =>
    "(SELECT revision FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND " +
    condition +
    " LIMIT " +
    limit +
    ")";
  // A display query with a broad topic may match tens of thousands of rows.
  // Bound its work without changing the pools used for mutation analysis.
  const largeDisplay = audience === "display" && largeScope;
  const pools = [
    select("fact_key=$4", 1),
    select("search_terms @> $5::text[]", 96),
    select(
      "(vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision) ORDER BY fact_key",
      128,
    ),
    "SELECT unnest($6::integer[]) AS revision",
  ];
  if (
    !key &&
    !identifiers.length &&
    !topic &&
    !numbered &&
    !day &&
    !dependencies &&
    !literals.length
  ) {
    const names = clauseKeys(text);
    if (names.length) {
      params.push(names);
      pools.push(select(`fact_key=ANY($${params.length}::text[])`, names.length));
    }
  }
  if (businessId && !key) {
    params.push(businessId);
    // A popular reference must not evict the actual record at the term cap.
    pools.push(`(SELECT e.revision FROM personal_events e JOIN memory_projection p
        ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.revision=e.revision
        AND p.fact_key=e.fact_key AND p.usable
        WHERE e.owner=$1 AND e.agent_id=$2 AND e.data ? 'businessId'
          AND lower(e.data->>'businessId')=$${params.length}
        ORDER BY e.revision DESC LIMIT 96)`);
  }
  for (const term of key ? [] : spans) {
    params.push(term);
    pools.push(select("search_terms @> $" + params.length + "::text[]", 64));
  }
  // A clipped edge must not hide a second exact match after the first
  // indexed page. Carry one sentinel row and withhold a unique answer
  // if we cannot exhaust the scoped evidence within this budget.
  const cues =
    !key &&
    !issue &&
    !topic &&
    !day &&
    !dependencies &&
    !numbered &&
    !identifiers.length &&
    !literals.length &&
    !businessId
      ? bodyCues(text)
      : undefined;
  // When the live vector path has already failed, keep the ordinary
  // lexical fallback. Do not compound an outage with extra numeric scans.
  if (cues && found && !found.incomplete) {
    pools.push(...numericPostings(params, cues));
  }
  const quoteBudget = 128;
  let quoted: string | undefined;
  if (!key && !identifiers.length && literals.length) {
    const terms = new Set<string>();
    for (const { phrase } of literals) {
      const inside = [...interiorTerms(phrase)];
      for (const word of inside.slice(0, 24)) terms.add(word);
      // A date in the quoted body is a lexical clue only. Preserve complete
      // date edges even if the other edge ends in a partial reference.
      for (const [date] of phrase.matchAll(/(?<![a-z\d_-])\d{4}-\d{2}-\d{2}(?!\d)/gu)) {
        for (const word of tokens(date)) terms.add(word);
      }
    }
    if (terms.size) {
      params.push([...terms]);
      let condition = "search_terms @> $" + params.length + "::text[]";
      if (day) {
        const date = "$" + params.push(day + "T00:00:00Z") + "::timestamptz";
        condition +=
          " AND valid_from>=" + date + " AND valid_from<" + date + "+interval '24 hours'";
      }
      // A final number can stop halfway through a token. Only use its prefix
      // at a known token boundary (e.g. "金额为123" or "34-123", never "AB-123").
      // Bound metadata separately; neither a partial index nor a truncated
      // posting list can turn an overflow into a unique answer.
      // A list request with a clipped structured code often matches a
      // year's worth of invoices. Scan more *metadata* for this narrow
      // shape only. Keep the 128 body limit, never infer a missing digit,
      // and never use a partial code as an exact business identifier.
      const listPrefix =
        literals.length === 1 && terms.size >= 3 && asksForMatches(literals[0].intent)
          ? literals[0].phrase.match(/(?<![a-z0-9])[a-z]{2}-[0-9]{4}-([0-9]{2,4})$/u)?.[1]
          : undefined;
      const prefix =
        listPrefix ??
        (literals.length === 1 && terms.size >= 3
          ? literals[0].phrase.match(/(?:\p{Script=Han}|[0-9][-_ ])([0-9]{3,24})$/u)?.[1]
          : undefined);
      if (prefix) {
        const metadataBudget = listPrefix ? 4096 : 512;
        const part = "$" + params.push(prefix);
        quoted = `(WITH postings AS MATERIALIZED (
          SELECT revision,search_terms FROM memory_projection
          WHERE owner=$1 AND agent_id=$2 AND usable AND ${condition}
          LIMIT ${metadataBudget + 1})
          SELECT revision FROM postings p WHERE CASE WHEN
            (SELECT count(*) FROM postings) BETWEEN ${quoteBudget + 1} AND ${metadataBudget}
            AND NOT EXISTS (SELECT 1 FROM memory_projection WHERE owner=$1 AND agent_id=$2
              AND usable AND (vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision))
          THEN EXISTS (SELECT 1 FROM unnest(p.search_terms) AS word(term)
            WHERE starts_with(word.term,${part}::text))
          ELSE true END LIMIT ${quoteBudget + 1})`;
      } else quoted = select(condition, quoteBudget + 1);
      pools.push("(SELECT revision FROM quoted)");
    }
  }
  // A dated display search can accumulate hundreds of otherwise plausible
  // vector/term hits outside the requested day. Filter before fetching the
  // event JSON. Prerequisites may legitimately have a different start day.
  let displayDay = "";
  const anchor = numbered ?? topic;
  if (!key && (anchor || day || dependencies)) {
    const filter = ["p.owner=$1", "p.agent_id=$2", "p.usable"];
    const bind = (arg: unknown) => {
      params.push(arg);
      return "$" + params.length;
    };
    if (day) {
      const date = bind(day + "T00:00:00Z");
      const interval =
        "p.valid_from>=" +
        date +
        "::timestamptz AND p.valid_from<" +
        date +
        "::timestamptz+interval '24 hours'";
      filter.push(interval);
      if (largeDisplay && !dependencies) displayDay = " AND " + interval;
    }
    if (anchor) {
      const parts = [...tokens(anchor)];
      if (parts.length) {
        const terms = bind(parts) + "::text[]";
        // Popular topics cluster in part of the publication index. A
        // constant array can lead PostgreSQL to filter hundreds of
        // thousands of entries for a small LIMIT. Use the same initplan
        // for ordinary retrieval and display. Authority and validity are
        // still checked on the resulting revisions below.
        filter.push("p.search_terms @> " + (largeScope ? "(SELECT " + terms + ")" : terms));
      }
    }
    if (largeDisplay && identifiers.length) filter.push("p.search_terms @> $5::text[]");
    if ((day || largeDisplay) && literals.length) {
      // Intersect date, subject and phrase BEFORE capping a popular phrase.
      // Literal verification below remains mandatory even with an index hit.
      const words = [...new Set(spans.flat())];
      if (words.length) filter.push("p.search_terms @> " + bind(words) + "::text[]");
    }
    const root = "SELECT p.revision FROM memory_projection p WHERE " + filter.join(" AND ");
    // The title is part of the business key. Prefer exact matches there
    // before searching the much larger body-term index. Retain a body
    // fallback for records whose topic is only mentioned in the document.
    if (topic && !numbered && !identifiers.length && !literals.length && (day || dependencies)) {
      const a = bind(topic);
      const scoped = filter.filter((f) => !f.startsWith("p.search_terms"));
      // Read both ends of the scoped dependency index. A late import
      // must not evict every original source from a recurring title.
      const edges =
        "SELECT DISTINCT d.downstream_revision AS revision FROM memory_dependencies d JOIN memory_projection p ON p.owner=d.owner AND p.agent_id=d.agent_id AND p.fact_key=d.downstream_key AND p.revision=d.downstream_revision WHERE p.usable AND d.owner=$1 AND d.agent_id=$2 AND d.relation='depends' AND position(lower(" +
        a +
        ") in lower(d.downstream_key))>0";
      const exactTitle =
        dependencies && !day
          ? "(" +
            edges +
            " ORDER BY revision ASC LIMIT 32) UNION (" +
            edges +
            " ORDER BY revision DESC LIMIT 32)"
          : "SELECT p.revision FROM memory_projection p WHERE " +
            scoped.join(" AND ") +
            " AND position(lower(" +
            a +
            ") in lower(p.fact_key))>0 LIMIT 96";
      const fallback = dependencies
        ? "SELECT p.revision FROM memory_dependencies d JOIN memory_projection p ON p.owner=d.owner AND p.agent_id=d.agent_id AND p.fact_key=d.downstream_key AND p.revision=d.downstream_revision WHERE d.relation='depends' AND " +
          filter.join(" AND ") +
          " LIMIT 64"
        : root + " LIMIT 96";
      pools.push(
        "(WITH titles AS MATERIALIZED (" +
          exactTitle +
          ") SELECT revision FROM titles UNION ALL SELECT f.revision FROM (" +
          fallback +
          ") f WHERE NOT EXISTS(SELECT 1 FROM titles))",
      );
    } else if (dependencies && !identifiers.length) {
      pools.push(`(SELECT p.revision FROM memory_dependencies d
       JOIN memory_projection p ON p.owner=d.owner AND p.agent_id=d.agent_id AND p.fact_key=d.downstream_key AND p.revision=d.downstream_revision
       WHERE d.relation='depends' AND ${filter.join(" AND ")} LIMIT 64)`);
    } else if (
      audience === "display" &&
      topic &&
      !numbered &&
      !day &&
      !dependencies &&
      !identifiers.length &&
      !literals.length
    ) {
      // Unordered LIMIT can spend every slot on goals or profiles and
      // suppress an otherwise valid clarification. Give displayable layers
      // priority before capping, retaining other layers as ambiguity evidence.
      // This is a ranking hint only. Visibility and versions are rechecked.
      if (largeDisplay) {
        // Cap each posting list before ranking. Sorting an entire topic can
        // touch every heap page on a cold start. Always reserve space for
        // displayable facts before considering any goals or profiles.
        const visible = "p.layer='fact' AND p.fact_key NOT LIKE '交通发票:%'";
        pools.push(`(WITH preferred AS MATERIALIZED (
          ${root} AND (${visible}) LIMIT 96
        ) SELECT revision FROM preferred UNION ALL SELECT revision FROM (
          ${root} AND NOT (${visible})
          LIMIT (96-(SELECT count(*) FROM preferred))
        ) other)`);
      } else {
        pools.push(
          "(" +
            root +
            " ORDER BY (p.layer='fact' AND p.fact_key NOT LIKE '交通发票:%') DESC, p.revision DESC LIMIT 96)",
        );
      }
    } else {
      pools.push("(" + root + " LIMIT 96)");
    }
  }
  // A signed name refinement is an exact key lookup. Do not leak
  // a similarly titled record when the selected key no longer exists.
  if (key) {
    pools.splice(1);
    params.length = 4;
  }
  const collect = (connection: Store) =>
    connection.query<{ data: Fact | null; quote_limited: boolean }>(
      `
    WITH ${quoted ? `quoted AS MATERIALIZED ${quoted},` : ""} hits AS MATERIALIZED (${pools.join(" UNION ")}),
    candidate AS MATERIALIZED (SELECT * FROM hits ${
      dependencies
        ? `UNION
       SELECT d.upstream_revision FROM hits h JOIN memory_dependencies d ON d.owner=$1
        AND d.agent_id=$2 AND d.relation='depends' AND d.downstream_revision=h.revision`
        : ""
    })
    SELECT e.data, false AS quote_limited, e.revision AS hit_revision FROM candidate c
    JOIN personal_events e ON e.owner=$1 AND e.agent_id=$2 AND e.revision=c.revision
    JOIN memory_projection p ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.fact_key=e.fact_key AND p.revision=e.revision
    WHERE p.usable AND NOT p.stale AND p.status='active' AND e.valid_time @> $3::timestamptz ${displayDay}
      AND p.valid_from <= $3::timestamptz AND (p.valid_until IS NULL OR p.valid_until > $3::timestamptz)
      AND NOT EXISTS(SELECT 1 FROM personal_events newer
        WHERE newer.owner=e.owner AND newer.agent_id=e.agent_id AND newer.fact_key=e.fact_key
          AND newer.revision>e.revision AND newer.valid_time @> $3::timestamptz)
    ${
      quoted
        ? `UNION ALL SELECT NULL, true, NULL
         WHERE EXISTS(SELECT 1 FROM quoted OFFSET ${quoteBudget} LIMIT 1)`
        : ""
    }
    ORDER BY hit_revision DESC NULLS FIRST`,
      params,
    );
  const collectPage = () =>
    measured("candidates", () =>
      db.transaction(async (tx) => {
        // A LIMIT on a high-frequency anchor can otherwise opt for a sequential
        // scan even if another constraint has no matches. Keep planner settings
        // local to this read and release the connection before the final check.
        await tx.query("SET LOCAL statement_timeout='3500ms'");
        await tx.query("SET LOCAL enable_seqscan=off");
        await tx.query("SET LOCAL jit=off");
        return collect(tx);
      }),
    );
  // The non-display suggestion path used to issue a second, unbounded
  // candidate query even after a cancelled vector scan. Use the same
  // per-statement limit without opting suggestions into display retries.
  const { rows } = largeScope
    ? await collectPage()
        .catch((error: unknown) => {
          if (largeDisplay && retry?.("candidates", error)) return collectPage();
          throw error;
        })
        .catch((error: unknown) => {
          if ((error as { code?: string })?.code === "57014")
            throw new AppError("本次查阅超时，请补充编号、日期或更具体的关键词。", 503);
          throw error;
        })
    : await measured("candidates", () => collect(db));
  // An overflowing index window can contain only stale or suppressed
  // records. Preserve its separate marker even when no event survives.
  const quoteLimited = rows.some((r) => r.quote_limited);
  const selected = rows
    .map((r) => r.data)
    .filter((f): f is Fact => f !== null && ![f.key, f.value, f.nextStep ?? ""].some(retired));
  const contains = (s: string, token: string) =>
    s.normalize("NFKC").toLowerCase().includes(token.normalize("NFKC").toLowerCase());
  let relevant = selected.filter((f) => {
    const label = [f.key, f.value, f.nextStep, f.businessId].join(" ");
    if (key && f.key !== key) return false;
    if (
      !literals.every((matches) => matches([f.key, f.value, f.nextStep].filter(Boolean).join(" ")))
    )
      return false;
    if (numbered && !contains(label, numbered)) return false;
    if (topic && !contains(label, topic)) return false;
    if (day && new Date(f.from).toISOString().slice(0, 10) !== day) return false;
    if (identifiers.length) {
      const exact = new Set(directTerms(label));
      if (!identifiers.every((id) => exact.has(id))) return false;
    }
    return !dependencies || Boolean(f.depends.length);
  });
  if (businessId) {
    const assigned = relevant.filter((f) => f.businessId?.toLowerCase() === businessId);
    // Old versions without a structured identifier can still be found.
    // A different structured ID is evidence of a citation, not ownership.
    relevant = assigned.length ? assigned : relevant.filter((f) => !f.businessId);
  }
  const strict =
    key || literals.length || identifiers.length || topic || numbered || day || dependencies;
  state.facts = strict ? relevant : selected;
  if (dependencies) {
    const byRevision = new Map(selected.map((f) => [f.revision, f]));
    const complete = new Set<Fact>();
    // Present each root next to its verified prerequisites. Do not infer
    // upstream evidence from a high vector score.
    const history =
      !day &&
      /(?:原始|上游|前置|依据|来源|前提).{0,18}(?:当前|现在|现有|最新|最终)(?:的)?(?:结论|结果|安排|状态|决定|计划)/u.test(
        text,
      );
    for (const r of orderedRoots(relevant, topic, history ? byRevision : undefined)) {
      const prior = r.depends.map((d) => byRevision.get(d.revision));
      if (prior.some((p, i) => !p || p.key !== r.depends[i].key)) continue;
      roots.add(r.revision);
      complete.add(r);
      for (const p of prior) if (p) complete.add(p);
    }
    state.facts = [...complete];
    state.facts.slice(0, 8).forEach((f, i) => {
      priority.set(f.revision, 100 - 8 * i);
    });
  } else if (topic || literals.length) {
    const weighQuote =
      literals.length === 1 && relevant.length > 1 ? quoteRelevance(text, literals[0]) : undefined;
    const ties =
      topic && !literals.length && !identifiers.length && !numbered && relevant.length > 1
        ? semanticTies(relevant, found?.scores, topic, constraints.detail === "")
        : undefined;
    for (const f of relevant) {
      const title = topic ? titleWeight(f.key, topic) : 0;
      priority.set(
        f.revision,
        title +
          (constraints.detail === "" ? 0 : (ties?.get(f.revision) ?? 0)) +
          (weighQuote?.(f.value) ?? 0),
      );
    }
    if (ties && constraints.detail === "") {
      for (const [revision, weight] of ties) dayRank.set(revision, weight);
    }
  }
  if (cues)
    for (const f of relevant) {
      const score = cues.score(f.value);
      if (score) priority.set(f.revision, score);
    }
  if (constraints.detail && relevant.length > 1) {
    // Rank by distinct residual clues. The date used for filtering is not
    // a clue in the body. A second date, time or amount can still be one.
    const observations = bodyCues(constraints.detail);
    if (observations)
      for (const f of relevant) {
        const extraScore = observations.score(f.value);
        if (extraScore) priority.set(f.revision, (priority.get(f.revision) ?? 0) + extraScore);
      }
  }
  const ambiguous = quoteLimited || (Boolean(strict) && relevant.length > 1);
  return {
    state,
    found,
    priority,
    dayRank,
    ambiguous,
    roots,
    constraints,
    quoteLimited,
    cancelled,
  };
}
