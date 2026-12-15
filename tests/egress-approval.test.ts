import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import {
  claimEgressApproval,
  prepareEgressApproval,
  reviewEgressApproval,
} from "../apps/server/src/egress-approval.ts";

test("reviewed egress binds request contents, owner and exactly one issuance", async (t) => {
  const db = await createStore();
  t.after(() => db.close());
  const request = {
    agentId: "alpha",
    credentialId: randomUUID(),
    target: "https://example.com/fixture",
    method: "POST" as const,
    scopes: ["write:fixture"],
    bodySha256: createHash("sha256").update("{}").digest("hex"),
  };
  const review = await prepareEgressApproval(db, "owner", request, "fixture-trace");
  assert.ok(review);
  const input = { ...request, actionHash: review.actionHash, approvalId: review.id };
  await assert.rejects(claimEgressApproval(db, "owner", input), { status: 403 });
  await reviewEgressApproval(db, "owner", review.id, {
    actionHash: review.actionHash,
    decision: "approve",
  });
  await assert.rejects(claimEgressApproval(db, "other-owner", input), { status: 403 });
  for (const change of [
    { agentId: "beta" },
    { method: "PUT" as const },
    { target: "https://example.com/other" },
    { bodySha256: "a".repeat(64) },
    { scopes: [] },
  ]) {
    await assert.rejects(claimEgressApproval(db, "owner", { ...input, ...change }), {
      status: 403,
    });
  }
  const attempts = await Promise.allSettled(
    Array.from({ length: 12 }, () => claimEgressApproval(db, "owner", input)),
  );
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
});
