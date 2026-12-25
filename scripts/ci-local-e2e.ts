import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import groups from "../e2e/groups.json";
import { assertDisposableTestDatabase } from "../src/test/assert-test-db";
import { runNode } from "./release-migrate.mjs";

const group = process.argv[2];

async function adminQuery(connectionString: string, sql: string) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// Use the production bundles built by ci:local:full. Give each invocation a
// fresh database so even an interrupted workflow cannot poison the next run.
async function main() {
  if (process.argv.length > 3 || (group !== undefined && !["public", "authenticated", "workflows", "ui"].includes(group))) {
    throw new Error("Usage: npm run ci:local:e2e [-- public|authenticated|workflows|ui]");
  }
  const { TEST_DATABASE_URL, npm_execpath: npm } = process.env;
  if (!TEST_DATABASE_URL || !npm) throw new Error("Run npm run ci:local:e2e with TEST_DATABASE_URL set");
  const url = assertDisposableTestDatabase(TEST_DATABASE_URL);
  // The workflow fixtures compare the database's TCP port and hostname.
  if (!["postgresql:", "postgres:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    [...url.searchParams.keys()].some(key => /^(host|hostaddr|port)$/i.test(key))) {
    throw new Error("Use a PostgreSQL TCP URL with 127.0.0.1 or localhost and the port in the authority");
  }
  await Promise.all([access(".next/BUILD_ID"), access("dist/server.js"), access("dist/seed.js")]);
  const admin = url.href;
  const name = `vch_browser_${randomBytes(8).toString("hex")}_test`;
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Browser checks interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  await adminQuery(admin, `CREATE DATABASE "${name}"`);
  try {
    url.pathname = `/${name}`;
    await runSuites(npm, url.href, controller);
  } finally {
    await adminQuery(admin, `DROP DATABASE "${name}" WITH (FORCE)`);
  }
}

async function runSuites(npm: string, database: string, controller: AbortController) {
  const { signal } = controller;
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  if (!address || typeof address === "string") throw new Error("Could not allocate a loopback port");
  const port = String(address.port);
  const data = await mkdtemp(join(tmpdir(), "vch-browser-"));
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: database, TEST_DATABASE_URL: database, NEXT_HOST: "127.0.0.1", PORT: port,
    APP_BASE_URL: origin, NEXT_PUBLIC_APP_URL: origin, REDIS_URL: "", SENTRY_DSN: "", VCONTROLHUB_WORKERS_DISABLED: "0",
    // Specs write the metric rows they assert on. The fleet sampler would
    // replace them with its own probe of the fixture hosts within a run.
    HEALTH_SAMPLE_INTERVAL_MINUTES: "60",
    // The AI journey answers as a model provider on this machine.
    AI_PROVIDER_PRIVATE_HOSTS: "127.0.0.1",
    // A forced stop can bypass Playwright's teardown. Keep its fixture
    // directories and browser profiles inside the runner's cleanup root.
    TMPDIR: data, TEMP: data, TMP: data,
    PLAYWRIGHT_BASE_URL: origin, PLAYWRIGHT_SKIP_WEB_SERVER: "1", CI: "true",
    PLAYWRIGHT_CHANNEL: "", E2E_VIEW: "", PUBLIC_STATUS_SCREENSHOT_DIR: "",
    NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", APP_SLUG: "vcontrolhub", AUTH_SESSION_COOKIE_NAME: "vcontrolhub_session",
    E2E_ISOLATED_ACCOUNT: "0", E2E_DIRECT_SESSION: "0", E2E_TRUST_LOCAL_DB_SESSION: "0", UI_FULL_MATRIX: "0",
    AUTH_SECRET: randomBytes(32).toString("hex"), AUTH_SESSION_SECRET: randomBytes(32).toString("hex"),
    ENCRYPTION_KEY: randomBytes(32).toString("hex"), ADMIN_INITIAL_PASSWORD: randomBytes(24).toString("hex"),
    STORAGE_ROOT: join(data, "storage"), VCH_STORAGE_ROOT: join(data, "storage"),
    IMAGE_UPLOAD_DIR: join(data, "images"), MEDIA_UPLOAD_TMP_DIR: join(data, "upload-tmp"),
    MEDIA_THUMB_CACHE_DIR: join(data, "thumbnails"),
    FILE_VERSION_DIR: join(data, "versions"), BACKUP_DIR: join(data, "backups"),
  };
  const authenticated = {
    ...env, E2E_DIRECT_SESSION: "1", E2E_TRUST_LOCAL_DB_SESSION: "1", E2E_ISOLATED_ACCOUNT: "1",
    E2E_USER: "vcontrolhub_e2e", E2E_DIRECT_USER: "vcontrolhub_e2e", E2E_PASS: randomBytes(24).toString("hex"),
  };
  function run(args: string[], options: NodeJS.ProcessEnv = env) {
    // Stop the entire npm / bash / Playwright tree before dropping the DB.
    return runNode(args.join(" "), args, process.cwd(), signal, { env: options, stopSignal: "SIGINT" });
  }
  const browsers = ["--project=chromium", "--project=firefox", "--project=webkit"];
  function test(group: string, files: string[], projects = browsers, workers = 1) {
    const specs = files.map(file => `e2e/${file}.spec.ts`);
    return run([require.resolve("@playwright/test/cli"), "test", ...specs, ...projects, `--workers=${workers}`, "--retries=0", "--reporter=list"], {
      ...(group === "public" ? env : authenticated), PLAYWRIGHT_OUTPUT_DIR: `.playwright-output/local/${group}`,
      UI_FULL_MATRIX: group === "full-site-ui" ? "1" : "0",
    });
  }
  try {
    await run(["node_modules/prisma/build/index.js", "db", "push"]);
    await run(["dist/seed.js"]);
    await mkdir(".playwright-output/local", { recursive: true });
    const logPath = `.playwright-output/local/server${group ? "-" + group : ""}.log`;
    const log = await open(logPath, "w");
    console.log(`Production server at ${origin} · log in ${logPath}`);
    const server = spawn(process.execPath, ["dist/server.js"], { stdio: ["ignore", log.fd, log.fd], env });
    const stopped = once(server, "exit").then(([code]) => {
      if (!server.killed) controller.abort(new Error(`Production server exited unexpectedly (${code})`));
    }, error => controller.abort(error));
    try {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        if (attempt >= 90) throw new Error("Production server failed to start");
        const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
        await response?.body?.cancel();
        if (response?.ok) break;
        await delay(1000);
      }
      if (!group || group === "public") {
        await test("public", groups.public);
      }
      if (!group || group === "authenticated") {
        await test("authenticated", groups.authenticated);
      }
      if (!group || group === "workflows") {
        await test("workflows", [...groups.layout, ...groups["journeys-1"], ...groups["journeys-2"], ...groups["journeys-3"]], ["--project=chromium"]);
      }
      if (!group || group === "ui") {
        const components = ".playwright-output/local/components";
        await run([npm, "run", "ui:showcase", "--", components]);
        await run([npm, "run", "ui:check", "--", components]);
        await test("site-ui", groups.ui, browsers, 2);
        if (process.env.UI_FULL_MATRIX === "1") await test("full-site-ui", ["ui-site"], ["--project=chromium"], 2);
      }
    } finally {
      server.kill();
      await stopped;
      await log.close();
      signal.throwIfAborted();
    }
  } finally {
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
