import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ActionService } from "../apps/server/src/actions.ts";
import { createStore } from "../apps/server/src/db.ts";

const dbUrl = process.env.MYMUSE_LIVE_DATABASE_URL;
const operation = "process-loss-after-ack";
const message = {
  kind: "email.send",
  data: {
    to: ["fixture@example.com"],
    cc: [],
    bcc: [],
    subject: "Fixture",
    body: "Fixture",
    attachmentIds: [],
  },
};
assert.ok(dbUrl, "Use an isolated MYMUSE_LIVE_DATABASE_URL");

async function execute(url: string) {
  const response = await fetch(url, {
    method: "POST",
    body: operation,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 201);
  return response.text();
}

if (process.argv[2] === "--child") {
  const owner = process.env.MYMUSE_FAULT_OWNER;
  const endpoint = process.env.MYMUSE_FAULT_ENDPOINT;
  assert.ok(owner && endpoint);
  const db = await createStore({ databaseUrl: dbUrl });
  const action = await new ActionService(db, {
    execute: () => execute(endpoint),
    connected: async () => true,
  }).propose(owner, message, operation);
  assert.ok(await db.claim(owner, action.id, "executing", new Date().toISOString()));
  assert.equal(await execute(endpoint), "accepted");
  // The separate process terminates after the receiver acknowledges and before recording an outcome.
  process.kill(process.pid, "SIGKILL");
} else {
  const output = process.argv[2];
  assert.ok(output, "Pass a report output path");
  const path = resolve(output);
  await mkdir(dirname(path), { recursive: true });
  const owner = `laptop-action-fault-${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let requests = 0;
  const evidence: Record<string, unknown> = {};
  const receiver = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      requests++;
      response.writeHead(201).end("accepted");
    });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const endpoint = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  const db = await createStore({ databaseUrl: dbUrl });
  let pass = false;
  let error: string | undefined;
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", fileURLToPath(import.meta.url), "--child"],
      {
        env: { ...process.env, MYMUSE_FAULT_OWNER: owner, MYMUSE_FAULT_ENDPOINT: endpoint },
        stdio: "ignore",
        timeout: 20_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, signal] = await once(child, "exit");
    assert.ok(code !== 0 || signal !== null);
    evidence.exit = { code, signal };
    assert.equal(requests, 1);
    const [record] = await db.list<{ id: string; status: string }>(owner, "actions");
    assert.equal(record.status, "executing");
    evidence.beforeRecovery = record.status;
    await db.recoverInterruptedActions(owner);
    const recovery = new ActionService(db, {
      execute: () => execute(endpoint),
      connected: async () => true,
    });
    const original = await recovery.propose(owner, message, operation);
    assert.equal(original.id, record.id);
    assert.equal(original.status, "outcome_unknown");
    evidence.afterRecovery = original.status;
    const approvals = await Promise.all(
      Array.from({ length: 12 }, () =>
        recovery.decide(owner, original.id, original.hash, "approve"),
      ),
    );
    assert.ok(approvals.every((approval) => approval.status === "outcome_unknown"));
    assert.equal(requests, 1);
    evidence.repeatedApprovals = approvals.length;
    pass = true;
  } catch (cause) {
    error = cause instanceof Error ? cause.message.split("\n")[0] : "Unknown failure";
  } finally {
    await db.close();
    receiver.closeAllConnections();
    await new Promise<void>((ready) => receiver.close(() => ready()));
    await writeFile(
      path,
      `${JSON.stringify(
        {
          kind: "process-loss-after-provider-acknowledgement",
          matrixId: 1,
          startedAt,
          environment: {
            os: process.platform,
            node: process.version,
            database: "isolated PostgreSQL 16",
          },
          provider: "process fault with loopback HTTP provider",
          samples: 1,
          numerator: Number(pass),
          denominator: 1,
          command: "node --import tsx benchmarks/provider-process-loss.ts <report.json>",
          limitations: [
            "Loopback HTTP receiver; no Google or external write.",
            "Recovery uses the production persistence and approval logic.",
          ],
          providerRequests: requests,
          evidence,
          error,
          durationMs: Math.round(performance.now() - started),
        },
        null,
        2,
      )}\n`,
    );
  }
  console.log(`Process loss after acknowledgement: ${pass ? "pass" : "fail"}`);
  if (!pass) process.exitCode = 1;
}
