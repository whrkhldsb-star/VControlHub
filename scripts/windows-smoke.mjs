#!/usr/bin/env node
// Exercise the release archive and the actual installer, without registering machine-wide startup tasks.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkInstalledLogin, waitForInstalledApp } from "./lib/installed-app-check.mjs";

if (process.platform !== "win32") throw new Error("Run the installer check on Windows");

async function loopbackPorts(count) {
  const servers = [];
  try {
    while (servers.length < count) {
      const server = createServer().listen(0, "127.0.0.1");
      servers.push(server);
      await once(server, "listening");
    }
    return servers.map(server => String(server.address().port));
  } finally {
    for (const server of servers) server.close();
  }
}

const [pgPort, web, ssh] = await loopbackPorts(3);
const pgPassword = randomBytes(24).toString("hex");
const origin = `http://127.0.0.1:${web}`;
const settings = {
  DATABASE_URL: `postgresql://postgres:${pgPassword}@127.0.0.1:${pgPort}/vch_windows_test`,
  ADMIN_INITIAL_PASSWORD: randomBytes(24).toString("hex"),
  AUTH_SESSION_SECRET: randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  SSH_WS_SECRET: randomBytes(32).toString("hex"),
  NEXT_HOST: "127.0.0.1", PORT: web, APP_BASE_URL: origin, TRUSTED_PROXY_HOPS: "0",
  SSH_WS_HOST: "127.0.0.1", SSH_WS_PORT: ssh, SSH_WS_ALLOWED_ORIGINS: origin,
  STORAGE_ROOT: "./storage", DOWNLOAD_ROOT: "./downloads", BACKUP_DIR: "./backups",
  IMAGE_UPLOAD_DIR: "./uploads", FILE_VERSION_DIR: "./file-versions", ARIA2_RPC_DIR: "./tmp/aria2",
  SEED_DEMO_DATA: "false",
};
const temp = await realpath(tmpdir());
const root = await mkdtemp(path.join(temp, "vchw-"));
const app = path.join(root, "app");
const pgData = path.join(root, "pgdata");
const env = {
  ...process.env, ...settings, NEXT_TELEMETRY_DISABLED: "1", REDIS_URL: "",
  PGHOST: "127.0.0.1", PGPORT: pgPort, PGUSER: "postgres", PGPASSWORD: pgPassword,
  PATH: [process.env.PGBIN, process.env.PATH].filter(Boolean).join(path.delimiter),
};
const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];
const run = (file, args, cwd = root) => execFileSync(file, args, { cwd, env, windowsHide: true, stdio: "inherit" });
const roles = [];
let started = false;
try {
  const commit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" }).trim();
  await mkdir(app);
  run("git", ["archive", "-o", path.join(root, "source.tar"), commit], process.cwd());
  run(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", "../source.tar"], app);
  await writeFile(path.join(app, ".env.local"), Object.entries(settings).map(([name, value]) => `${name}="${value}"\n`).join(""), { flag: "wx" });
  await writeFile(path.join(root, "pg.password"), pgPassword + "\n", { flag: "wx" });
  run("initdb", ["-D", pgData, "-U", "postgres", "-A", "scram-sha-256", "--pwfile", path.join(root, "pg.password"), "--locale=C", "-E", "UTF8"]);
  run("pg_ctl", ["-D", pgData, "-l", "postgres.log", "-o", `-h 127.0.0.1 -p ${pgPort}`, "-w", "start"]);
  started = true;
  run("createdb", ["vch_windows_test"]);
  run("powershell.exe", [...ps, "deploy/windows/install.ps1", "-SkipTasks"], app);

  const read = file => readFile(path.join(app, file), "utf8");
  const build = JSON.parse(await read(".next/vch-release.json"));
  assert.equal(build.commit, commit);
  assert.equal(build.version, JSON.parse(await read("package.json")).version);
  assert.equal(build.buildId, (await read(".next/BUILD_ID")).trim());
  // Only the disposable database: allow the seeded admin to exercise authenticated routes.
  run("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", "vch_windows_test", "-c",
    `UPDATE "User" SET "mustChangePassword"=false, status='ACTIVE' WHERE username='admin'`]);
  for (const role of ["web", "worker", "ssh-ws"]) {
    const child = spawn("powershell.exe", [...ps, "deploy/windows/run.ps1", "-Role", role, "-NodeExe", process.execPath],
      { env, cwd: app, windowsHide: true, stdio: "inherit" });
    await once(child, "spawn");
    roles.push(child);
  }
  await waitForInstalledApp(origin);
  run(process.execPath, ["scripts/check-ssh-gateway.mjs"], app);
  await checkInstalledLogin(origin, settings.ADMIN_INITIAL_PASSWORD);
  for (const child of roles) assert.equal(child.exitCode, null, "An installed role exited during startup");
  console.log(`Windows archive ${build.version} (${commit.slice(0, 12)}) passed installation and runtime checks`);
} finally {
  try {
    // Stop each launcher with its own Node child, even if another role has already exited.
    await Promise.all(roles.map(async child => {
      if (child.exitCode === null) run("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"]);
    }));
  } finally {
    if (started) run("pg_ctl", ["-D", pgData, "-m", "fast", "-w", "stop"]);
    assert.equal(path.dirname(root), temp);
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
