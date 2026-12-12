// @vitest-environment node
import { execSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";

const bundles = ["worker.js", "ssh-ws-proxy.js"];
beforeAll(() => {
  if (bundles.some(name => !existsSync(resolve("dist", name)))) {
    execSync("npm run build:runtime", { timeout: 45_000, windowsHide: true });
  }
}, 50_000);

// Use Node's actual CommonJS resolver, outside Vitest's aliases and module mocks.
// Only the startup settings reads need a database. Stop at the first safe point
// during startup, before any queue work or network listener is needed.
const bootAndStop = `
  const assert = require("node:assert/strict");
  const { writeSync } = require("node:fs");
  globalThis.__appPrisma__ = {
    setting: { findMany: async () => [], findUnique: async () => null },
    $disconnect: async () => { writeSync(1, "database disconnected\\n"); },
  };
  const listeners = process.listenerCount("SIGTERM");
  require(process.argv[1]);
  assert.equal("toJSON" in BigInt.prototype, false);
  assert.ok(process.listenerCount("SIGTERM") > listeners);
  // On Windows child.kill("SIGTERM") terminates the process without running JS handlers.
  process.emit("SIGTERM", "SIGTERM");
`;

it.each(bundles)("loads dist/%s in standalone Node and finishes SIGTERM teardown", name => {
  const child = spawnSync(process.execPath, ["-e", bootAndStop, resolve("dist", name)], {
    env: {
      NODE_ENV: "test",
      SystemRoot: process.env.SystemRoot,
      VCONTROLHUB_RUNTIME_ENV_LOADED: "true",
      DATABASE_URL: "postgresql://127.0.0.1:1/runtime_smoke_test",
      AUTH_SESSION_SECRET: "a".repeat(64), ENCRYPTION_KEY: "b".repeat(64), SSH_WS_SECRET: "c".repeat(64),
    },
    encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL", windowsHide: true,
  });
  const output = `${child.stdout}\n${child.stderr}`;
  expect(child.error, output).toBeUndefined();
  expect(output).not.toMatch(/MODULE_NOT_FOUND|Cannot find module|server-only|"level":"error"/);
  expect(child.status, output).toBe(0);
  expect(output).toContain("database disconnected");
  if (name === "worker.js") expect(output).toContain("standalone worker process shutdown complete");
});
