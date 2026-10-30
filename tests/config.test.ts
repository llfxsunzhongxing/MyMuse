import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertApiDeploymentConfig,
  browserWorkerUrl,
  type Config,
  readConfig,
  shadowedEnvKeys,
} from "../apps/server/src/config.ts";

const sampleConfig: Config = {
  mode: "sample",
  port: 8787,
  host: "127.0.0.1",
  publicUrl: "http://localhost:8787",
  dataDir: ".mymuse",
  agentBackend: "sample",
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  allowedOrigins: ["http://localhost:8081"],
};

function liveConfig(databaseUrl?: string): Config {
  return {
    ...sampleConfig,
    mode: "live",
    agentBackend: "model",
    databaseUrl,
  };
}

test("live mode requires PostgreSQL while sample and test fixtures can run independently", () => {
  const embedded = process.env.MYMUSE_EMBEDDED_DB;
  delete process.env.MYMUSE_EMBEDDED_DB;
  try {
    assert.throws(() => assertApiDeploymentConfig(liveConfig()), /DATABASE_URL/);
  } finally {
    if (embedded === undefined) delete process.env.MYMUSE_EMBEDDED_DB;
    else process.env.MYMUSE_EMBEDDED_DB = embedded;
  }
  assert.doesNotThrow(() =>
    assertApiDeploymentConfig(liveConfig("postgresql://mymuse:test@localhost/mymuse")),
  );
  assert.doesNotThrow(() => assertApiDeploymentConfig(sampleConfig));
  assert.doesNotThrow(() => assertApiDeploymentConfig({ ...liveConfig(), embeddedDatabase: true }));
});

test("web search is enabled by default with an explicit opt-out", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.WORKSPACE_MODE = "sample";
  process.env.AGENT_BACKEND = "model";
  process.env.HOST = "127.0.0.1";
  delete process.env.WEB_SEARCH_ENABLED;
  assert.equal(readConfig().webSearchEnabled, true);
  for (const value of ["true", "", "1", "TRUE"]) {
    process.env.WEB_SEARCH_ENABLED = value;
    assert.equal(readConfig().webSearchEnabled, true);
  }
  process.env.WEB_SEARCH_ENABLED = "false";
  assert.equal(readConfig().webSearchEnabled, false);
});

test("live mode uses the documented 600 request default and accepts an override", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.WORKSPACE_MODE = "live";
  process.env.AGENT_BACKEND = "model";
  process.env.DATABASE_URL = "postgresql://mymuse:test@localhost/mymuse";
  process.env.MYMUSE_ACCESS_KEY = "a".repeat(32);
  process.env.MYMUSE_ENCRYPTION_KEY = "fixture-encryption-key";
  process.env.HOST = "127.0.0.1";
  delete process.env.RATE_LIMIT_MAX;
  assert.equal(readConfig().rateLimitMax, 600);
  process.env.RATE_LIMIT_MAX = "321";
  assert.equal(readConfig().rateLimitMax, 321);
});

test("machine provider defaults to fake and rejects unknown providers", async () => {
  const { readConfig } = await import("../apps/server/src/config.ts");
  const old = process.env.MACHINE_PROVIDER;
  try {
    delete process.env.MACHINE_PROVIDER;
    assert.equal(readConfig().machineProvider, "fake");
    for (const provider of ["docker", "cloud-hypervisor"]) {
      process.env.MACHINE_PROVIDER = provider;
      assert.equal(readConfig().machineProvider, provider);
    }
    process.env.MACHINE_PROVIDER = "invalid";
    assert.throws(() => readConfig(), /MACHINE_PROVIDER/);
  } finally {
    if (old === undefined) delete process.env.MACHINE_PROVIDER;
    else process.env.MACHINE_PROVIDER = old;
  }
});

test("browser worker URL keeps an existing scheme and adds http to host:port", () => {
  assert.equal(browserWorkerUrl(undefined), undefined);
  assert.equal(browserWorkerUrl("  "), undefined);
  assert.equal(browserWorkerUrl("http://127.0.0.1:8790"), "http://127.0.0.1:8790");
  assert.equal(browserWorkerUrl("https://browser.internal:8790"), "https://browser.internal:8790");
  assert.equal(browserWorkerUrl("mymuse-browser-h4fx:8790"), "http://mymuse-browser-h4fx:8790");
});

test("environment variables that override a different .env value are reported by name", () => {
  const file = { OPENAI_API_KEY: "sk-or-file", MODEL: "openai/gpt-5", PORT: "8787", EMPTY: "" };
  const env = { OPENAI_API_KEY: "sk-proj-system", MODEL: "openai/gpt-5", EMPTY: "set" };
  assert.deepEqual(shadowedEnvKeys(file, env), ["OPENAI_API_KEY", "EMPTY"]);
  assert.deepEqual(shadowedEnvKeys(file, {}), []);
});

test("legacy computer provider remains validated for migration compatibility", async () => {
  const { readConfig } = await import("../apps/server/src/config.ts");
  const keys = [
    "COMPUTER_PROVIDER",
    "COMPUTER_ENABLED",
    "E2B_API_KEY",
    "COMPUTER_E2B_TEMPLATE",
    "COMPUTER_DEPLOYMENT_ID",
  ];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys.slice(0, 5)) delete process.env[key];
    assert.equal(readConfig().computerProvider, "docker");
    process.env.COMPUTER_DEPLOYMENT_ID = " ";
    assert.equal(readConfig().computerDeploymentId, undefined);
    delete process.env.COMPUTER_DEPLOYMENT_ID;
    process.env.COMPUTER_PROVIDER = "k8s";
    assert.throws(() => readConfig(), /COMPUTER_PROVIDER/);
    process.env.COMPUTER_PROVIDER = "e2b-desktop";
    process.env.COMPUTER_ENABLED = "true";
    process.env.E2B_API_KEY = " ";
    assert.throws(() => readConfig(), /E2B_API_KEY/);
    process.env.E2B_API_KEY = "fixture-key";
    // A team-wide sandbox namespace needs an explicit, unique deployment id.
    assert.throws(() => readConfig(), /COMPUTER_DEPLOYMENT_ID/);
    process.env.COMPUTER_DEPLOYMENT_ID = "fixture-deployment";
    const config = readConfig();
    assert.equal(config.computerProvider, "e2b-desktop");
    assert.equal(config.computerE2bTemplate, "desktop");
    assert.equal(config.e2bApiKey, "fixture-key");
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
