// Only for live, read-only suggestions. Never pass this partial view to
// the mutation, conflict, historical or action-authorisation paths.
import type { Store } from "./db.ts";
import { loadRetiredPolicy } from "./memory-projection.ts";
import { literalLookup, tokens } from "./memory-rank.ts";
import type { Fact } from "./personal.ts";
import { directTerms, valueTerm } from "./pg-bounded.ts";
import { exactKeyCoverage, pgSearch } from "./pg-memory.ts";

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
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT
 coalesce(max(revision),0)=$3 AND statement_timestamp()>=$4::timestamptz
 AND ($5::timestamptz IS NULL OR statement_timestamp()<$5::timestamptz) AS ok
 FROM personal_events WHERE owner=$1 AND agent_id=$2`,
    [owner, agentId, state.revision, state.instant, state.boundary ?? null],
  );
  return rows[0].ok;
}

async function readWindow(db: Store, owner: string, agentId: string) {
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
function searchSpans(text: string) {
  const phrase = literalLookup(text)?.phrase;
  // A quoted prefix can end partway through a date, number or identifier.
  // Keep exact substring verification, but do not require a truncated token.
  const raw = [...tokens(phrase ? phrase.replace(/[a-z0-9]+$/i, "") : text)];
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

// Explicit identifiers and dates constrain evidence. They do not add
// evidence, turn a question into a write, or authorize another scope.
export function queryConstraints(text: string) {
  const input = text.normalize("NFKC");
  const ids = directTerms(input);
  const numbered = input.match(
    /(?:机构|公司|联系人|客户|用户|项目|组织|订单|工单|账号|行程|团队|仓库|会议室)\s*[-#]?\s*\d{3,}(?![\d年月日点分时元])/u,
  )?.[0];
  const recordDay = input.match(/\b(\d{4}-\d\d-\d\d)\s*(?:当天|当日|那天|这一天)/u)?.[1];
  const day =
    recordDay &&
    Number.isFinite(Date.parse(recordDay)) &&
    new Date(recordDay).toISOString().slice(0, 10) === recordDay
      ? recordDay
      : undefined;
  const dependencies =
    /(?:依赖(?:的|哪些|谁|什么)|前置条件|上游(?:记录|依据|事实|依赖)|前提条件)/u.test(input);
  const subject = (
    input.match(
      /(?:查找|查询|检索|找出|关于|核对|确认)\s*([^,。;?！]{1,40}?)\s*的(?:那条|所有|相关|私人|当前)?(?:记录|安排|信息|依赖|前提|前置条件)/u,
    )?.[1] ??
    input.match(
      /(?:^|[，,。])\s*([^。;,?！]{1,32}?)\s*(?:所依赖|依赖|的(?:前置条件|上游|依赖))/u,
    )?.[1] ??
    input.match(
      /(?:^|[，,。])\s*(?:请)?把\s*([^,。;?！]{1,32}?)\s*相关的(?:信息|记录|安排|资料)/u,
    )?.[1] ??
    input.match(/(?:记过|记录过)\s*(.{1,28}?)的(?:安排|信息|记录)/u)?.[1]
  )?.trim();
  const topic =
    subject && !/(?:编号|代码|对应|邮箱|「|」|“|”)/u.test(subject) && !directTerms(subject).length
      ? subject
      : undefined;
  if (literalLookup(text))
    return { ids, numbered: undefined, day: undefined, topic: undefined, dependencies: false };
  return { ids, numbered, day, topic, dependencies };
}

// A number assigned to a record and a reference pasted into its text
// serve different lookups. Only an explicit field constraint is binding.
export function requestedBusinessId(text: string) {
  const intent = (literalLookup(text)?.intent ?? text).normalize("NFKC").toLowerCase();
  const ids = [
    ...intent.matchAll(
      /(?:业务编号|记录编号|单号|编号|业务id)\s*(?:为|是|:|#)?\s*([a-z]{2}-\d{4}-\d{5})\b/gu,
    ),
  ];
  if (ids.length !== 1) return;
  const match = ids[0];
  if (/提(?:到|及)|引用|包含|出现|涉及|正文|关联|参考/u.test(intent.slice(0, match.index))) return;
  if (
    /被.{0,12}引用|出现在|在哪些.{0,12}(?:正文|记录|提过)/u.test(
      intent.slice(match.index + match[0].length),
    )
  )
    return;
  return match[1];
}

export async function boundedCandidates(
  db: Store,
  owner: string,
  agentId: string,
  text: string,
  url: string | undefined,
  expand: () => Promise<string>,
) {
  const w = await readWindow(db, owner, agentId);
  const { ids: identifiers, topic, dependencies, numbered, day } = queryConstraints(text);
  const businessId = identifiers.length ? requestedBusinessId(text) : undefined;
  const keyOnly = identifiers.length > 0 || !w.visible || w.due;
  const spans = identifiers.length && !literalLookup(text) ? [] : searchSpans(text);
  const query = keyOnly ? text : await expand();
  // For a complete business ID the old path already discarded every vector
  // candidate. Keep authorization and freshness checks, avoid a useless scan.
  const [found, retired] = await Promise.all([
    url
      ? (keyOnly
          ? exactKeyCoverage(db, owner, agentId)
          : pgSearch(db, url, owner, agentId, query)
        ).catch(() => null)
      : null,
    loadRetiredPolicy(db, owner, agentId, w.instant),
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
  if (due || !w.visible)
    return {
      state,
      priority,
      ambiguous: false,
      found: due && found ? { ...found, incomplete: true } : found,
    };
  const params: unknown[] = [
    owner,
    agentId,
    w.instant,
    text,
    identifiers.length ? identifiers : [valueTerm(text)],
    identifiers.length ? [] : [...(found?.scores.keys() ?? [])],
  ];
  const select = (condition: string, limit: number) =>
    "(SELECT revision FROM memory_projection WHERE owner=$1 AND agent_id=$2 AND usable AND " +
    condition +
    " LIMIT " +
    limit +
    ")";
  const pools = [
    select("fact_key=$4", 1),
    select("search_terms @> $5::text[]", 96),
    select(
      "(vector_model IS NULL OR search_terms IS NULL OR vector_revision IS DISTINCT FROM revision) ORDER BY fact_key",
      128,
    ),
    "SELECT unnest($6::integer[]) AS revision",
  ];
  if (!identifiers.length && !topic && !numbered && !day && !dependencies && !literalLookup(text)) {
    const names = clauseKeys(text);
    if (names.length) {
      params.push(names);
      pools.push(select(`fact_key=ANY($${params.length}::text[])`, names.length));
    }
  }
  if (businessId) {
    params.push(businessId);
    // A popular reference must not evict the actual record at the term cap.
    pools.push(`(SELECT e.revision FROM personal_events e JOIN memory_projection p
        ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.revision=e.revision
        AND p.fact_key=e.fact_key AND p.usable
        WHERE e.owner=$1 AND e.agent_id=$2 AND e.data ? 'businessId'
          AND lower(e.data->>'businessId')=$${params.length}
        ORDER BY e.revision DESC LIMIT 96)`);
  }
  for (const term of spans) {
    params.push(term);
    pools.push(select("search_terms @> $" + params.length + "::text[]", 64));
  }
  const anchor = numbered ?? topic;
  if (anchor || day || dependencies) {
    const filter = ["p.owner=$1", "p.agent_id=$2", "p.usable"];
    const bind = (arg: unknown) => {
      params.push(arg);
      return "$" + params.length;
    };
    if (day) {
      const date = bind(day + "T00:00:00Z");
      filter.push(
        "p.valid_from>=" +
          date +
          "::timestamptz AND p.valid_from<" +
          date +
          "::timestamptz+interval '24 hours'",
      );
    }
    if (anchor) {
      const parts = [...tokens(anchor)];
      if (parts.length) filter.push("p.search_terms @> " + bind(parts) + "::text[]");
    }
    const root = "SELECT p.revision FROM memory_projection p WHERE " + filter.join(" AND ");
    // The title is part of the business key. Prefer exact matches there
    // before searching the much larger body-term index. Retain a body
    // fallback for records whose topic is only mentioned in the document.
    if (topic && !numbered && !identifiers.length && (day || dependencies)) {
      const a = bind(topic);
      const scoped = filter.filter((f) => !f.startsWith("p.search_terms"));
      const exactTitle =
        dependencies && !day
          ? "SELECT d.downstream_revision AS revision FROM memory_dependencies d JOIN memory_projection p ON p.owner=d.owner AND p.agent_id=d.agent_id AND p.fact_key=d.downstream_key AND p.revision=d.downstream_revision WHERE p.usable AND d.owner=$1 AND d.agent_id=$2 AND d.relation='depends' AND position(lower(" +
            a +
            ") in lower(d.downstream_key))>0 LIMIT 64"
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
    } else {
      pools.push("(" + root + " LIMIT 96)");
    }
  }
  const { rows } = await db.query<{ data: Fact }>(
    `
    WITH hits AS MATERIALIZED (${pools.join(" UNION ")}),
    candidate AS MATERIALIZED (SELECT * FROM hits ${
      dependencies
        ? `UNION
       SELECT d.upstream_revision FROM hits h JOIN memory_dependencies d ON d.owner=$1
        AND d.agent_id=$2 AND d.relation='depends' AND d.downstream_revision=h.revision`
        : ""
    })
    SELECT e.data FROM candidate c
    JOIN personal_events e ON e.owner=$1 AND e.agent_id=$2 AND e.revision=c.revision
    JOIN memory_projection p ON p.owner=e.owner AND p.agent_id=e.agent_id AND p.fact_key=e.fact_key AND p.revision=e.revision
    WHERE p.usable AND NOT p.stale AND p.status='active' AND e.valid_time @> $3::timestamptz
      AND p.valid_from <= $3::timestamptz AND (p.valid_until IS NULL OR p.valid_until > $3::timestamptz)
      AND NOT EXISTS(SELECT 1 FROM personal_events newer
        WHERE newer.owner=e.owner AND newer.agent_id=e.agent_id AND newer.fact_key=e.fact_key
          AND newer.revision>e.revision AND newer.valid_time @> $3::timestamptz)
    ORDER BY e.revision DESC`,
    params,
  );
  const selected = rows.map((r) => r.data);
  const contains = (s: string, token: string) =>
    s.normalize("NFKC").toLowerCase().includes(token.normalize("NFKC").toLowerCase());
  let relevant = selected.filter((f) => {
    const label = [f.key, f.value, f.nextStep, f.businessId].join(" ");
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
  const strict = identifiers.length || numbered || day || dependencies;
  state.facts = strict ? relevant : selected;
  if (dependencies) {
    const byRevision = new Map(selected.map((f) => [f.revision, f]));
    const complete = new Set<Fact>();
    // Present each root next to its verified prerequisites. Do not infer
    // upstream evidence from a high vector score.
    for (const r of relevant) {
      const prior = r.depends.map((d) => byRevision.get(d.revision));
      if (prior.some((p, i) => !p || p.key !== r.depends[i].key)) continue;
      complete.add(r);
      for (const p of prior) if (p) complete.add(p);
    }
    state.facts = [...complete];
    state.facts.slice(0, 8).forEach((f, i) => {
      priority.set(f.revision, 100 - 8 * i);
    });
  } else if (topic) {
    for (const f of relevant) priority.set(f.revision, contains(f.key, topic) ? 7 : 4);
  }
  const ambiguous = Boolean(strict || topic) && relevant.length > 1;
  return { state, found, priority, ambiguous };
}
