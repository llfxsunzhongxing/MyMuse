import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lexicalCandidates,
  mergeCandidates,
  retrievalConfig,
  retrieve,
  type AnnBackend,
  type RetrievalRow,
} from "../apps/server/src/retrieval.ts";

const now = "2026-12-19T00:00:00.000Z";

function row(overrides: Partial<RetrievalRow> & Pick<RetrievalRow, "factKey" | "text">): RetrievalRow {
  return {
    owner: "u1",
    agentId: "default",
    revision: 1,
    status: "active",
    usable: true,
    ...overrides,
  };
}

test("exact business keys and lexical matches stay scoped to the authorized owner and agent", async () => {
  const rows = [
    row({
      factKey: "project:报销:000001",
      text: "project:报销:000001 编号 SC-2026-12345 交通报销 800 元",
      chunkId: "101",
    }),
    row({
      owner: "u2",
      factKey: "project:报销:000002",
      text: "project:报销:000002 编号 SC-2026-12345 交通报销 800 元",
      chunkId: "102",
    }),
    row({
      agentId: "other",
      factKey: "project:报销:000003",
      text: "project:报销:000003 编号 SC-2026-12345 交通报销 800 元",
      chunkId: "103",
    }),
  ];
  const response = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "请查找编号 SC-2026-12345 对应的记录",
    now,
    rows,
    mode: "lexical",
  });
  assert.equal(response.degraded, false);
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].factKey, "project:报销:000001");
  assert.equal(response.results[0].source, "exact-key");
  assert.equal(response.diagnostics.authorizedChunks, 1);
  assert.equal(response.actionsPaused, false);
});

test("read-time validation drops stale, withdrawn, blocked and expired candidates", async () => {
  const rows = [
    row({
      factKey: "住址",
      revision: 1,
      text: "住址 海星路12号",
      chunkId: "1",
      validUntil: "2026-12-18T00:00:00.000Z",
    }),
    row({ factKey: "住址", revision: 2, text: "住址 朝阳路35号", chunkId: "2" }),
    row({ factKey: "计划", text: "计划 周末骑行", chunkId: "3", status: "retracted" }),
    row({ factKey: "结论", text: "结论 周末骑行安排", chunkId: "4", blockedBy: ["住址"] }),
  ];
  const ann: AnnBackend = {
    async search() {
      return [
        { chunkId: "1", score: 0.99 },
        { chunkId: "2", score: 0.88 },
        { chunkId: "3", score: 0.97 },
        { chunkId: "4", score: 0.96 },
      ];
    },
  };
  const response = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "住址 周末骑行",
    now,
    rows,
    mode: "ann",
    ann,
  });
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].factKey, "住址");
  assert.equal(response.results[0].revision, 2);
  assert.equal(response.staleDropped, 3);
});

test("weighted and RRF merges keep exact-key priority and deduplicate fact versions", () => {
  const candidates = [
    { factKey: "a", revision: 1, score: 1, source: "exact-key" as const },
    { factKey: "b", revision: 1, score: 1, source: "lexical" as const },
    { factKey: "b", revision: 1, score: 0.9, source: "ann" as const },
    { factKey: "c", revision: 1, score: 0.8, source: "lexical" as const },
    { factKey: "c", revision: 1, score: 0.8, source: "ann" as const },
  ];
  const weighted = mergeCandidates(candidates, "weighted");
  assert.equal(weighted[0].factKey, "a");
  assert.equal(weighted.filter((item) => item.factKey === "b").length, 1);
  const b = weighted.find((item) => item.factKey === "b");
  assert.equal(b?.source, "ann");
  assert.ok((b?.score ?? 0) > (weighted.find((item) => item.factKey === "c")?.score ?? 0));
  const rrf = mergeCandidates(candidates, "rrf");
  assert.equal(rrf[0].factKey, "a");
  assert.equal(rrf.filter((item) => item.factKey === "b").length, 1);
});

test("ANN failure, backlog and unknown ids degrade safely and pause actions when untrusted", async () => {
  const rows = [
    row({ factKey: "住址", text: "住址 朝阳路35号", chunkId: "10" }),
    row({ factKey: "偏好", text: "偏好 周末骑行", chunkId: "11" }),
  ];
  let calls = 0;
  const failing: AnnBackend = {
    async search() {
      calls++;
      throw new Error("sidecar timeout");
    },
  };
  const degraded = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "住址 周末骑行",
    now,
    rows,
    mode: "hybrid",
    ann: failing,
  });
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.effectiveMode, "lexical");
  assert.equal(degraded.incomplete, true);
  assert.match(degraded.degradedReason ?? "", /sidecar timeout/);
  assert.ok(degraded.results.length > 0);
  assert.equal(degraded.actionsPaused, false);

  const backlog = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "住址",
    now,
    rows,
    mode: "ann",
    backlog: 5000,
    ann: failing,
  });
  assert.equal(backlog.degraded, true);
  assert.equal(calls, 1, "backlog must skip the ANN call");
  assert.match(backlog.degradedReason ?? "", /backlog/);

  const foreign: AnnBackend = {
    async search() {
      return [{ chunkId: "999", score: 0.99 }];
    },
  };
  const unsafe = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "住址",
    now,
    rows,
    mode: "ann",
    ann: foreign,
  });
  assert.equal(unsafe.scopeViolations, 1);
  assert.equal(unsafe.actionsPaused, true);
  assert.equal(unsafe.results.some((item) => item.chunkId === "999"), false);

  const empty = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "不存在的编号 ZZ-2099-00000",
    now,
    rows: [],
    mode: "lexical",
  });
  assert.equal(empty.results.length, 0);
  assert.equal(empty.actionsPaused, true);
});

test("exact mode requests exact scoring and retrieval config parses switches", async () => {
  const rows = [row({ factKey: "住址", text: "住址 朝阳路35号", chunkId: "10" })];
  let exactFlag: boolean | undefined;
  const ann: AnnBackend = {
    async search(input) {
      exactFlag = input.exact;
      return [{ chunkId: "10", score: 0.9 }];
    },
  };
  const response = await retrieve({
    owner: "u1",
    agentId: "default",
    query: "住址",
    now,
    rows,
    mode: "exact",
    ann,
  });
  assert.equal(exactFlag, true);
  assert.equal(response.results[0].source, "ann");
  assert.equal(response.degraded, false);
  const config = retrievalConfig({
    MYMUSE_RETRIEVAL_BACKEND: "hybrid",
    MYMUSE_RETRIEVAL_DEGRADE: "lexical",
    MYMUSE_RETRIEVAL_BACKLOG_MAX: "50",
    MYMUSE_RETRIEVAL_MERGE: "rrf",
    MYMUSE_RETRIEVAL_TIMEOUT_MS: "1200",
  } as NodeJS.ProcessEnv);
  assert.deepEqual(
    { mode: config.mode, degradeMode: config.degradeMode, merge: config.merge },
    { mode: "hybrid", degradeMode: "lexical", merge: "rrf" },
  );
  assert.equal(config.backlogMax, 50);
  assert.equal(config.timeoutMs, 1200);
  assert.ok(lexicalCandidates("住址", rows).length > 0);
});
