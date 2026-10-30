import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { browserFixture } from "./helpers/browser.ts";

test("sensitive human API writes are attributable and recoverable as a batch", async (t) => {
  const previous = process.env.MYMUSE_AUDIT_HTTP;
  process.env.MYMUSE_AUDIT_HTTP = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.MYMUSE_AUDIT_HTTP;
    else process.env.MYMUSE_AUDIT_HTTP = previous;
  });
  const fixture = await browserFixture(t, () => ({ data: {} }));
  const server = await createApp(fixture.db, fixture.config);
  t.after(() => server.agent.stop());
  const { token } = await server.auth.session();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const created = await server.app.request("/api/memory", {
    method: "POST",
    headers,
    body: JSON.stringify({
      agentId: "default",
      scope: "shared",
      layer: "background",
      text: "HTTP audit fixture",
      source: "audit test",
      status: "observed",
    }),
  });
  assert.equal(created.status, 201);
  const response = await server.app.request("/api/security?limit=20", { headers });
  assert.equal(response.status, 200);
  const security = (await response.json()) as {
    audit: Array<{
      action: string;
      actor_spiffe_id: string;
      origin: string;
      human_request_id: string;
      policy_version: string;
      trace_id: string;
      batch_id?: string;
    }>;
    auditBatches: Array<{ item_count: number; action_summary: string[]; trace_id: string }>;
  };
  const event = security.audit.find((item) => item.action === "api.post");
  assert.ok(event);
  assert.match(event.actor_spiffe_id, /^spiffe:\/\//);
  assert.equal(event.origin, "human");
  assert.ok(event.human_request_id);
  assert.ok(event.policy_version);
  assert.ok(event.trace_id);
  assert.ok(event.batch_id);
  const batch = security.auditBatches.find((item) => item.trace_id === event.trace_id);
  assert.ok(batch);
  assert.equal(batch.item_count, 1);
  assert.deepEqual(batch.action_summary, ["api.post"]);
});
