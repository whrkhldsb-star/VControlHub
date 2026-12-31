// @vitest-environment node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runtimeAssets } from "../runtime-assets.mjs";

const pwsh = process.env.TEST_PWSH || "powershell.exe";
const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
const builtFiles = [...runtimeAssets(scripts), "node_modules/version", ".next/server/page.js", ".next/static/main.js"];
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture() {
  const app = realpathSync.native(await mkdtemp(path.join(tmpdir(), "vch-win-install-")));
  roots.push(app);
  for (const dir of ["deploy", "deploy/windows", "deploy/lib", "node_modules", ".next", "dist", "bin"]) await mkdir(path.join(app, dir));
  for (const file of ["windows/install.ps1", "windows/publish-release.ps1", "windows/read-install-env.mjs", "lib/release-directories.txt", "runtime-assets.mjs", "check-aria2-secret.mjs", "check-node-version.mjs", "env.production.example"]) {
    await copyFile(path.resolve("deploy", file), path.join(app, "deploy", file));
  }
  await writeFile(path.join(app, "deploy/windows/run.ps1"), "# versioned fixture runner");
  await writeFile(path.join(app, "package.json"), JSON.stringify({ scripts }));
  await mkdir(path.join(app, "public"));
  await writeFile(path.join(app, "public/version"), "new");
  await writeFile(path.join(app, "deploy/check-upgrade-migrations.mjs"), "process.exit(0)");
  await mkdir(path.join(app, "scripts"));
  await writeFile(path.join(app, "scripts/release-migrate.mjs"), RELEASE_MIGRATE_FIXTURE);
  for (const artifact of ["node_modules/version", ".next/BUILD_ID", "dist/server.js", "dist/worker.js", "dist/ssh-ws-proxy.js"]) await writeFile(path.join(app, artifact), "old");
  return app;
}

// The release migration's stand-in: it records how it was started, and fails after its snapshot on request.
const RELEASE_MIGRATE_FIXTURE = [
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'const args = process.argv.slice(2);',
  'appendFileSync(process.env.FIXTURE + "/migrations.log", JSON.stringify({ args, cwd: process.cwd() }) + "\\n");',
  'if (process.env.BREAK_AT === "migration") {',
  '  writeFileSync(args[args.indexOf("--snapshot-record") + 1], "pre-migrate-20261213T000000Z.sql.gz\\n");',
  "  process.exit(1);",
  "}",
].join("\n");

const roles = ["VControlHub Web", "VControlHub Worker", "VControlHub SSH WS"];
// Exercise the real build, switching, and rollback control flow using a task
// scheduler in memory. Filesystem moves and the readiness probe run in PowerShell.
const harness = `
$ErrorActionPreference = 'Stop'
$app = $env:FIXTURE
$env:PORT = '4891'
$env:NEXT_HOST = '::1'
$global:tasks = @{
  'VControlHub Web' = @{ TaskPath='\\'; TaskName='VControlHub Web'; State='Running'; Xml='old-web' }
  'VControlHub Worker' = @{ TaskPath='\\'; TaskName='VControlHub Worker'; State='Ready'; Xml='old-worker' }
}
if ($env:BREAK_AT -eq 'fresh') { $global:tasks = @{} }
if (Test-Path (Join-Path $app '.vch-releases/current/.env.local')) {
  foreach ($task in $tasks.Values) {
    $task.Xml = '<Task><Arguments>-ConfigFile &quot;' + [Security.SecurityElement]::Escape((Join-Path $app '.env.local')) + '&quot;</Arguments></Task>'
  }
}
if ($env:PREVIOUS_RELEASE) {
  $legacyRunner = Join-Path (Join-Path $app 'deploy/windows') 'run.ps1'
  foreach ($task in $tasks.Values) {
    $task.Xml = '<Task><Actions><Exec><Arguments>-File &quot;' + [Security.SecurityElement]::Escape($legacyRunner) + '&quot;</Arguments></Exec></Actions></Task>'
  }
}
# Scheduler fixtures exercise cutover. The Windows-only test checks the live ACL policy.
function Assert-MaintenancePath($Path,[switch]$Tree) { }
function Get-ScheduledTask($TaskPath, $TaskName) {
  if ($TaskName) { $tasks[$TaskName] }
  elseif ($TaskPath -and !$tasks.Count) { throw 'No tasks found with the specified TaskPath' }
  else { $tasks.Values }
}
function Export-ScheduledTask($TaskPath, $TaskName) { $tasks[$TaskName].Xml }
function Stop-ScheduledTask($InputObject) { $InputObject.State = 'Ready' }
function New-ScheduledTaskSettingsSet { 'settings' }
function New-ScheduledTaskPrincipal { 'principal' }
function New-ScheduledTaskAction($Execute, $Argument) {
  if (!$Argument.Contains((Join-Path $app '.vch-releases/current/.env.local'))) { throw 'Configuration must follow the installed revision' }
  'action'
}
function New-ScheduledTaskTrigger { 'trigger' }
function Register-ScheduledTask($TaskName, $Xml, $TaskPath) {
  if ($env:BREAK_AT -eq 'register' -and $TaskName -eq 'VControlHub SSH WS' -and !$Xml) { throw 'register failure' }
  if (!$Xml) { $Xml = 'new' }
  $tasks[$TaskName] = @{ TaskPath='\\'; TaskName=$TaskName; State='Ready'; Xml=$Xml }
}
function Start-ScheduledTask($TaskName) {
  if ($env:BREAK_AT -eq 'start' -and $TaskName -eq 'VControlHub Worker' -and $tasks[$TaskName].Xml -eq 'new') { throw 'start failure' }
  $tasks[$TaskName].State = 'Running'
}
function Unregister-ScheduledTask($TaskName, $TaskPath, $Confirm) { $tasks.Remove($TaskName) }
function Start-Sleep { }
function Invoke-WebRequest($Uri, $TimeoutSec, [switch]$UseBasicParsing) {
  if ($env:BREAK_AT -eq 'health' -and $tasks['VControlHub Web'].Xml -eq 'new') { throw 'unavailable' }
  if ($tasks['VControlHub Web'].Xml -ne 'new') { $global:restoredProbe = $Uri }
  if ($Uri -ne 'http://[::1]:4891/login') { throw "Incorrect IPv6 health endpoint $Uri" }
  @{ StatusCode=200 }
}
function npm.cmd {
  if ($PWD.Path -eq $app) { throw 'build touched live working directory' }
  if ($args[0] -eq 'ci' -and $env:BREAK_AT -ne 'fresh' -and $tasks['VControlHub Web'].State -ne 'Running') { throw 'web stopped before build' }
  $global:LASTEXITCODE = 0
  if ($env:BREAK_AT -eq 'build' -and $args[1] -eq 'build') { $global:LASTEXITCODE=1 }
  if ($args[1] -eq 'build:runtime') {
    foreach ($dir in @('node_modules','.next','dist')) { New-Item -ItemType Directory $dir | Out-Null }
    foreach ($f in @('${[...builtFiles, "prisma/migrations/001/migration.sql"].join("','")}')) {
      if ((Test-Path -LiteralPath $f) -or ($f -eq 'dist/reset-2fa.js' -and $env:BREAK_AT -eq 'runtime')) { continue }
      $target = Join-Path $PWD $f
      [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
      [IO.File]::WriteAllText($target, 'new')
    }
  }
}
try { & (Join-Path $app 'deploy/windows/publish-release.ps1') -AppDir $app -NodeExe $env:NODE_EXE -SkipSeed -PreviousRelease $env:PREVIOUS_RELEASE }
catch { $failure = $_.ToString() }
@{ failure=$failure; tasks=$tasks; restoredProbe=$global:restoredProbe } | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $app 'result.json') -Encoding utf8
`;

describe.skipIf(process.platform !== "win32" && !process.env.TEST_PWSH)("Windows staged installer", () => {
  it.each(["restore", "build", "runtime", "migration", "register", "start", "health", "success", "fresh"])("handles %s and preserves the role definitions and runtime on failure", async phase => {
    const app = await fixture();
    if (phase === "restore") await writeFile(path.join(app, ".restore-files.jsonl"), "");
    if (phase === "fresh") {
      for (const dir of ["node_modules", ".next", "dist"]) await rm(path.join(app, dir), { recursive: true });
    }
    const keys = ["AUTH_SESSION_SECRET", "SSH_WS_SECRET", "STORAGE_DIRECT_ACCESS_SECRET", "ARIA2_RPC_SECRET", "ENCRYPTION_KEY", "ADMIN_INITIAL_PASSWORD"];
    await writeFile(path.join(app, ".env.local"), ["PORT=4891", "NEXT_HOST=::1", "DATABASE_URL=postgresql://localhost/windows_test",
      ...keys.map(key => key + "=fixture-value")].join("\n"));
    const env = { ...process.env };
    for (const key of [...keys, "DATABASE_URL", "SSH_WS_PORT"]) delete env[key];
    execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", harness], {
      env: { ...env,
        FIXTURE: app, NODE_EXE: process.execPath, BREAK_AT: phase },
    });
    const result = JSON.parse((await readFile(path.join(app, "result.json"), "utf8")).replace(/^\uFEFF/, ""));
    const committed = phase === "success" || phase === "fresh";
    const releaseDir = path.join(app, ".vch-releases");
    const versions = await readdir(releaseDir).catch(() => []);
    expect(versions.length).toBe(committed ? 1 : 0);
    const runtime = committed ? path.join(releaseDir, versions[0]!) : app;
    if (committed) expect(await readFile(path.join(runtime, "public/version"), "utf8")).toBe("new");
    for (const file of ["node_modules/version", ".next/BUILD_ID", "dist/server.js", "dist/worker.js", "dist/ssh-ws-proxy.js"]) {
      expect(await readFile(path.join(runtime, file), "utf8"), result.failure).toBe(committed ? "new" : "old");
    }
    // Every phase after the build migrates through the release migration, into the installation's backups.
    const migrations = (await readFile(path.join(app, "migrations.log"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(migrations).toEqual(["restore", "build", "runtime"].includes(phase) ? [] : [{
      args: ["--pre-migrate-backup", "--backup-dir", path.join(app, "backups"), "--snapshot-record", expect.stringMatching(/pre-migrate-snapshot\.txt$/)],
      cwd: expect.stringContaining(".vch-upgrade-"),
    }]);
    if (committed) {
      expect(result.failure).toBeNull();
      for (const role of roles) expect(result.tasks[role]).toMatchObject({ Xml: "new", State: "Running" });
    } else {
      expect(result.failure).toMatch(({ restore: /offline restore/, build: /Next.js build failed/, runtime: /Missing production runtime artifacts/, migration: /Release migration failed/, register: /register failure/, start: /start failure/, health: /did not become ready/ })[phase]!);
      expect(result.tasks[roles[0]!]).toMatchObject({ Xml: "old-web", State: "Running" });
      expect(result.tasks[roles[1]!]).toMatchObject({ Xml: "old-worker", State: "Ready" });
      expect(result.tasks[roles[2]!]).toBeUndefined();
    }
  }, 30000);

  it("keeps real backup members and restores all program files after a second release fails", async () => {
    const app = await fixture();
    const env = { ...process.env };
    const keys = ["DATABASE_URL", "AUTH_SESSION_SECRET", "SSH_WS_SECRET", "STORAGE_DIRECT_ACCESS_SECRET", "ARIA2_RPC_SECRET", "ENCRYPTION_KEY", "ADMIN_INITIAL_PASSWORD"];
    for (const key of [...keys, "SSH_WS_PORT", "IMAGE_UPLOAD_DIR"]) delete env[key];
    await writeFile(path.join(app, ".env.local"), ["PORT=4891", "NEXT_HOST=::1", "IMAGE_UPLOAD_DIR=./photos",
      ...keys.map(key => key + "=" + (key === "DATABASE_URL" ? "postgresql://localhost/windows_test" : "fixture-value"))].join("\n"));
    for (const dir of ["storage", "photos", "scripts"]) await mkdir(path.join(app, dir), { recursive: true });
    await writeFile(path.join(app, "storage/item"), "data");
    await writeFile(path.join(app, "photos/image"), "original");
    const helper = "scripts/backup.mjs";
    await writeFile(path.join(app, helper), "old helper");
    const publish = async (phase: string) => {
      execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", harness], {
        env: { ...env, FIXTURE: app, NODE_EXE: process.execPath, BREAK_AT: phase },
      });
      return JSON.parse((await readFile(path.join(app, "result.json"), "utf8")).replace(/^\uFEFF/, ""));
    };
    expect((await publish("fresh")).failure).toBeNull();
    const live = path.join(app, ".vch-releases/current");
    expect((await lstat(path.join(live, "storage"))).isDirectory()).toBe(true);
    expect(await readFile(path.join(live, "storage/item"), "utf8")).toBe("data");
    await writeFile(path.join(app, helper), "new helper");
    await writeFile(path.join(app, ".env.local"), (await readFile(path.join(app, ".env.local"), "utf8")) + "\nNEW_VERSION=1");
    await writeFile(path.join(app, "public/version"), "changed");
    await writeFile(path.join(app, "upgrade-only"), "new");
    await writeFile(path.join(app, "photos/image"), "saved before cutover");
    const failed = await publish("health");
    expect(failed.failure).toMatch(/did not become ready/);
    expect(failed.tasks[roles[0]!].Xml.replaceAll("\\", "/")).toContain(".vch-releases/current/.env.local");
    expect(failed.restoredProbe).toBe("http://[::1]:4891/login");
    expect(await readFile(path.join(live, helper), "utf8")).toBe("old helper");
    expect(await readFile(path.join(live, "public/version"), "utf8")).toBe("new");
    expect(await readFile(path.join(live, ".env.local"), "utf8")).not.toContain("NEW_VERSION");
    await expect(lstat(path.join(live, "upgrade-only"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(live, "photos/image"), "utf8")).toBe("saved before cutover");
    expect((await publish("success")).failure).toBeNull();
    expect(await readFile(path.join(live, helper), "utf8")).toBe("new helper");
    expect(await readFile(path.join(app, "storage/item"), "utf8")).toBe("data");
  }, 30000);

  it("keeps the three newest programs it replaced", async () => {
    // Each is a complete program of about 1.5 GB, and none was ever removed.
    const app = await fixture();
    const keys = ["AUTH_SESSION_SECRET", "SSH_WS_SECRET", "STORAGE_DIRECT_ACCESS_SECRET", "ARIA2_RPC_SECRET", "ENCRYPTION_KEY", "ADMIN_INITIAL_PASSWORD"];
    const env = { ...process.env };
    for (const key of [...keys, "DATABASE_URL", "SSH_WS_PORT"]) delete env[key];
    await writeFile(path.join(app, ".env.local"), ["PORT=4891", "NEXT_HOST=::1", "DATABASE_URL=postgresql://localhost/windows_test", ...keys.map(key => key + "=fixture-value")].join("\n"));
    const publish = async (phase: string) => {
      execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", harness], { env: { ...env, FIXTURE: app, NODE_EXE: process.execPath, BREAK_AT: phase } });
      return JSON.parse((await readFile(path.join(app, "result.json"), "utf8")).replace(/^\uFEFF/, ""));
    };
    expect((await publish("fresh")).failure).toBeNull();
    // Programs earlier releases replaced, under the names they were archived by, the oldest first.
    const releases = path.join(app, ".vch-releases");
    const earlier = ["0b0e6b2e-0000-4000-8000-000000000001", "f00dfeed-0000-4000-8000-000000000002", "1a2b3c4d-0000-4000-8000-000000000003"];
    for (const [index, name] of earlier.entries()) {
      await mkdir(path.join(releases, name, "node_modules"), { recursive: true });
      const replaced = new Date(Date.UTC(2026, 11, index + 1));
      await utimes(path.join(releases, name), replaced, replaced);
    }
    expect((await publish("success")).failure).toBeNull();
    const kept = (await readdir(releases)).filter(name => name !== "current");
    expect(kept).toHaveLength(3);
    expect(kept).toEqual(expect.arrayContaining(earlier.slice(1)));
    expect(await readFile(path.join(releases, "current/.next/BUILD_ID"), "utf8")).toBe("new");
  }, 60000);

  it.each(["build", "migration", "health"])("restores the complete legacy version when %s fails", async phase => {
    const app = await fixture();
    const prior = await fixture();
    const keys = ["AUTH_SESSION_SECRET", "SSH_WS_SECRET", "STORAGE_DIRECT_ACCESS_SECRET", "ARIA2_RPC_SECRET", "ENCRYPTION_KEY", "ADMIN_INITIAL_PASSWORD"];
    const env = { ...process.env };
    for (const key of [...keys, "DATABASE_URL", "SSH_WS_PORT"]) delete env[key];
    for (const dir of [app, prior]) {
      await mkdir(path.join(dir, "scripts"), { recursive: true });
      await writeFile(path.join(dir, "scripts/backup.mjs"), dir === prior ? "previous helper" : "replacement helper");
      await writeFile(path.join(dir, ".env.local"), ["PORT=4891", "NEXT_HOST=::1", "DATABASE_URL=postgresql://localhost/windows_test",
        ...keys.map(key => key + "=fixture-value")].join("\n"));
    }
    await writeFile(path.join(prior, "public/version"), "previous public");
    execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", harness], {
      env: { ...env, FIXTURE: app, NODE_EXE: process.execPath, BREAK_AT: phase, PREVIOUS_RELEASE: prior },
    });
    const result = JSON.parse((await readFile(path.join(app, "result.json"), "utf8")).replace(/^\uFEFF/, ""));
    expect(result.failure).toBeTruthy();
    const restored = result.tasks[roles[0]!];
    expect(restored.State).toBe("Running");
    expect(restored.Xml.replaceAll("\\", "/")).toContain(prior.replaceAll("\\", "/") + "/deploy/windows/run.ps1");
    expect(await readFile(path.join(prior, "scripts/backup.mjs"), "utf8")).toBe("previous helper");
    expect(await readFile(path.join(prior, "public/version"), "utf8")).toBe("previous public");
  }, 30000);

  it.skipIf(process.platform !== "win32")("rejects an ordinary users' writable directory for SYSTEM tasks", async () => {
    const app = await fixture();
    execFileSync("icacls.exe", [app, "/grant", "*S-1-5-32-545:(OI)(CI)M"]);
    const script = '. $env:TRUST_CHECK; try { Assert-MaintenancePath $env:FIXTURE } catch { exit 23 }; exit 0';
    expect(() => execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, FIXTURE: app, TRUST_CHECK: path.resolve("deploy/windows/install.ps1") },
    })).toThrow(expect.objectContaining({ status: 23 }));
  });

  it("generates distinct random aria2 secrets at first install", async () => {
    const secrets: string[] = [];
    for (let i = 0; i < 2; i++) {
      const app = await fixture();
      if (process.platform !== "win32") {
        await symlink(process.execPath, path.join(app, "bin/node.exe"));
        await writeFile(path.join(app, "bin/npm.cmd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      expect(() => execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(app, "deploy/windows/install.ps1"), "-SkipTasks"], {
        stdio: "pipe", env: { ...process.env, PATH: path.join(app, "bin") + path.delimiter + process.env.PATH },
      })).toThrow();
      const env = await readFile(path.join(app, ".env.local"), "utf8");
      const secret = /^ARIA2_RPC_SECRET="([A-Za-z0-9_-]{64})"/m.exec(env)?.[1];
      expect(secret).toBeTruthy();
      secrets.push(secret!);
    }
    expect(new Set(secrets).size).toBe(2);
  }, 30000);
});
