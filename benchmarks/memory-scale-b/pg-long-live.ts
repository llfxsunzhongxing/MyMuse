// Synthetic only. Exercise the application read path, not a direct substring oracle.
// Documents are split before ingestion; this does not raise the 600-character field limit.
import assert from "node:assert/strict";
import { createStore } from "../../apps/server/src/db.ts";
import {
  chunkText,
  processOutbox,
  reconcileProjection,
} from "../../apps/server/src/memory-projection.ts";
import { change, remember, snapshot, usable } from "../../apps/server/src/personal.ts";
import { pgSearch, preparePg, readyForTask } from "../../apps/server/src/pg-memory.ts";
import { suggest } from "../../apps/server/src/suggest.ts";

const destination = new URL(process.env.MYMUSE_CAPACITY_PG ?? "");
assert(
  destination.hostname === "127.0.0.1" &&
    destination.port === "25489" &&
    destination.protocol === "postgresql:" &&
    destination.username === "mymuse_scale_b" &&
    /^\/mymuse_long[0-9]{3,5}$/.test(destination.pathname) &&
    !destination.search &&
    !destination.hash,
);
const url = process.env.MYMUSE_BENCH_URL!;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
assert(
  process.env.MYMUSE_PG_BOUNDED === "on" && process.env.MYMUSE_RETRIEVAL_BACKEND === "pgvector",
);
assert(!process.env.MYMUSE_MEMORY_API_KEY);

const positions = ["head", "middle", "tail", "boundary", "repeated"] as const;
type Position = (typeof positions)[number];
const notes = [
  "福利院采购的助听器",
  "无障碍坡道验收",
  "龙舟训练场地",
  "民宿退房押金",
  "新生入学体检",
  "鸟类迁徙观测站",
  "地下车库照明",
  "迎春花展展位",
  "个人所得税补缴",
  "红茶包装图样",
  "康复诊所的颈椎牵引",
  "舞蹈社期末演出",
  "仓库灭火器年检",
  "少儿围棋启蒙班",
  "火车站失物招领",
  "河道清淤工程",
  "雨林徒步路线",
  "美术馆雕塑修复",
  "幼儿园绘本借阅",
  "古籍善本装帧",
  "手风琴调音预约",
  "午餐配送餐具回收",
  "供水管道检漏",
  "植树节苗木认领",
  "中秋月饼礼盒",
];
const pad = (n: number) =>
  "接到这份材料时已经是周六下午。办事员核对了登记日期，把记录装订好，放进档案袋里。其余附件另存备查。"
    .repeat(60)
    .slice(0, n);
const prefix =
  "我想把几件跨度比较长的事情分开处理。先看看手里已经有的背景材料，检查一下记录的来龙去脉，方便在见面前把信息准备齐全。";
const details = (text: string) => prefix.repeat(16).slice(0, 790 - text.length) + text;

type Probe = { position: Position; code: string; note: string; targets: Set<string> };
function material(i: number, documents: boolean) {
  const position = positions[i % positions.length];
  const key = "档案" + i;
  const size = documents ? 2400 : 600;
  const code = "QQ-2026-" + String(20000 + i);
  const note = notes[i];
  const cue = note + "的登记凭据" + code;
  const at =
    position === "head"
      ? 0
      : position === "middle"
        ? Math.floor((size - cue.length) / 2)
        : position === "tail"
          ? size - cue.length
          : position === "boundary"
            ? (documents ? 1792 : 192 - key.length - 1) - Math.floor(cue.length / 2)
            : 73;
  const repeat = position === "repeated" ? pad(Math.floor(size / 2)) + cue : "";
  const body = (pad(at) + cue + repeat + pad(size)).slice(0, size);
  assert.equal(body.length, size);
  assert.equal(change.safeParse({ key, expected: 0, value: body }).success, !documents);
  const rows = (documents ? chunkText(body) : [body]).map((value, n) => ({
    key: documents ? key + "." + n : key,
    value,
  }));
  const targets = new Set(rows.filter((r) => r.value.includes(cue)).map((r) => r.key));
  assert(targets.size);
  if (position === "boundary") {
    const chunks = chunkText(documents ? body : key + " " + body);
    assert(chunks.some((x) => x.endsWith(cue.slice(0, Math.floor(cue.length / 2)))));
    assert(chunks.some((x) => x.includes(cue)));
  }
  return { rows, probe: { position, code, note, targets } };
}
type Stats = { n: number; top1: number; hit8: number; paused: number; times: number[] };
function measures() {
  return { n: 0, top1: 0, hit8: 0, paused: 0, times: [] } as Stats;
}
function report(row: Stats) {
  const { times, ...rest } = row;
  const sorted = [...times].sort((a, b) => a - b);
  const quantile = (p: number) =>
    Math.ceil(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] * 100) / 100;
  return { ...rest, p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) };
}
const recheck = process.argv.includes("--recheck");
const db = await createStore({ databaseUrl: destination.href });
const scope = "default";
let model = "";
async function settle(owner: string) {
  const drained = await processOutbox(db, owner, scope, {
    modelFingerprint: model,
    chunkVersion: 2,
    embeddingUrl: url,
    maxEvents: 5000,
  });
  assert.equal(drained.failed, 0);
  assert(await readyForTask(db, owner, scope));
  assert((await reconcileProjection(db, owner, scope)).ok);
}
async function diagnose(owner: string, probes: Probe[], values: Map<string, string>) {
  const state = await snapshot(db, owner, scope);
  const active = state.facts.filter(usable);
  assert.equal(active.length, values.size - probes[0].targets.size);
  for (const f of active) assert.equal(f.value, values.get(f.key));
  const misses = [];
  const outcomes: Record<string, number> = {};
  for (const p of probes.slice(1)) {
    const direct = "请找出" + p.note + "的登记凭据。";
    for (const [kind, text] of Object.entries({ name: direct, longName: details(direct) })) {
      const { related } = await suggest(db, owner, { text }, url);
      const section = kind + "." + p.position;
      outcomes[section] = (outcomes[section] ?? 0) + Number(p.targets.has(related[0]));
      if (p.targets.has(related[0])) continue;
      const winner = values.get(related[0]) ?? "";
      const next = related.findIndex((k) => p.targets.has(k));
      const complete = values.get(related[next]) ?? "";
      const tail = Array.from(winner).slice(-32).join("");
      misses.push({
        i: probes.indexOf(p),
        kind,
        next: next < 0 ? null : next + 1,
        containsTitle: winner.includes(p.note),
        fullId: winner.includes(p.code),
        commonPrefix: tail.length > 0 && complete.startsWith(tail),
        heading: tail.includes(p.note),
        left: winner.length - winner.lastIndexOf(p.note) - p.note.length,
      });
    }
  }
  console.log(JSON.stringify({ owner, checks: 2 * (probes.length - 1), outcomes, misses }));
  return 0;
}
async function run(documents: boolean) {
  const owner = documents ? "source-documents" : "limit-facts";
  const probes: Probe[] = [];
  const profile = new Map<string, Stats>();
  const values = new Map<string, string>();
  let revision = 0;
  for (let i = 0; i < notes.length; i++) {
    const { rows, probe } = material(i, documents);
    probes.push(probe);
    for (const row of rows) {
      values.set(row.key, row.value);
      if (!recheck) await remember(db, owner, { expected: revision++, ...row });
    }
  }
  if (recheck) return diagnose(owner, probes, values);
  await remember(db, owner, {
    agentId: "separate",
    expected: 0,
    key: "隔离档案",
    value: probes[0].code + "外部副本",
  });
  await settle(owner);
  const count = await db.query<{ n: string }>(
    "SELECT count(*) AS n FROM memory_chunks WHERE owner=$1 AND agent_id=$2 AND embedding IS NOT NULL",
    [owner, scope],
  );
  assert(Number(count.rows[0].n) >= revision);
  const sample = await pgSearch(db, url, owner, scope, details(probes[0].note));
  assert(sample.scores.size > 0 && !sample.incomplete);
  const start = performance.now();
  const failures: string[] = [];
  for (const probe of probes) {
    const byName = "请找出" + probe.note + "的登记凭据。";
    const byCode = "请查登记编号" + probe.code + "的原文。";
    for (const [kind, text] of Object.entries({
      name: byName,
      id: byCode,
      longName: details(byName),
      longId: details(byCode),
    })) {
      const tick = performance.now();
      const response = await suggest(db, owner, { text }, url);
      const timing = performance.now() - tick;
      const first = probe.targets.has(response.related[0]);
      const found = response.related.some((k) => probe.targets.has(k));
      const paused = !!response.retrieval?.actionsPaused;
      assert(!response.related.includes("隔离档案"));
      assert(response.retrieval?.bounded);
      for (const section of [kind, kind + "." + probe.position]) {
        const row = profile.get(section) ?? measures();
        row.times.push(timing);
        row.n++;
        row.top1 += Number(first);
        row.hit8 += Number(found);
        row.paused += Number(paused);
        profile.set(section, row);
      }
      if (!found || paused)
        failures.push(kind + "." + probe.position + "." + probes.indexOf(probe));
    }
  }
  const seconds = (performance.now() - start) / 1000;
  const stale = probes[0];
  for (const key of stale.targets) {
    await remember(db, owner, {
      expected: revision++,
      key,
      value: "登记凭据撤回",
      status: "retracted",
    });
  }
  // Test both the unconsumed interval and the fully reconciled state.
  for (let i = 0; i < 2; i++) {
    const current = await suggest(
      db,
      owner,
      { text: details("核对登记编号" + stale.code + "。") },
      url,
    );
    assert(!current.related.some((k) => stale.targets.has(k) || k === "隔离档案"));
    if (!i) await settle(owner);
  }
  const results = Object.fromEntries(Array.from(profile, ([k, r]) => [k, report(r)]));
  console.log(
    JSON.stringify({
      owner,
      model,
      length: documents ? 2400 : 600,
      records: probes.length,
      longQueryLength: 790,
      stored: revision - stale.targets.size,
      chunks: Number(count.rows[0].n),
      seconds,
      withdrawalChecks: 2,
      rssMaxKiB: process.resourceUsage().maxRSS,
      results,
      failures,
    }),
  );
  return failures.length;
}
try {
  if (!recheck)
    assert.equal((await db.query("SELECT 1 FROM personal_events LIMIT 1")).rows.length, 0);
  model = await preparePg(db, url);
  const failures = (await run(false)) + (await run(true));
  assert.equal(failures, 0);
} finally {
  await db.close();
}
