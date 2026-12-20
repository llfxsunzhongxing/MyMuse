import "./telemetry.ts";
import { pgEnabled, startPgWorker } from "./pg-memory.ts";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { createStore } from "./db.ts";
import { shutdownTelemetry } from "./telemetry.ts";

const config = readConfig();
const db = await createStore({
  dataDir: `${config.dataDir}/postgres`,
  databaseUrl: config.databaseUrl,
});
if (pgEnabled() && (!config.databaseUrl || !config.agentCoreUrl))
  throw Error("pgvector requires PostgreSQL and Agent Core");
const stopIndex =
  pgEnabled() && config.agentCoreUrl ? await startPgWorker(db, config.agentCoreUrl) : undefined;
await db.recoverInterruptedActions();
const { app, agent } = await createApp(db, config);
if (config.taskWorkerEnabled) agent.start();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
  console.log(`MyMuse ${config.mode} API ready at ${config.publicUrl}`),
);
const shutdown = () => {
  server.close(() => {
    void agent
      .stop()
      .then(() => stopIndex?.())
      .then(() => db.close())
      .then(() => shutdownTelemetry())
      .then(() => process.exit(0));
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
