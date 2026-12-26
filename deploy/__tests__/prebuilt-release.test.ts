// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runtimeAssets } from "../runtime-assets.mjs";

const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "bash";
const database = "DATABASE_URL=postgresql://fixture/installed\n";
// An installed environment holds the secrets of the release it runs.
const installedEnv = database + 'STORAGE_DIRECT_ACCESS_SECRET="fixture-direct-access"\n';
const manifestPath = "bundle/prebuilt-manifest.json";
let root: string;

async function put(file: string, value = "candidate") {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, value);
}

const read = (file: string) => readFile(path.join(root, file), "utf8");

// Keep the actual source sync, private staging, migration sequence, cutover,
// health gate and rollback. Replace only host services and database commands.
const host = `
set -euo pipefail
export FIXTURE="$PWD" APP_DIR="$PWD/app" DEPLOY_LOCK="$PWD/lock" ENV_FILE="$PWD/app/.env.local"
export LOG="$PWD/calls" SKIP_PRE_BACKUP=1 SKIP_POST_CHECK=1 SKIP_PACKAGES=1
unset SOURCE_DIR REPO_URL UPGRADE_COMMIT DESTDIR RUNTIME_ENV_FILE
unset STORAGE_ROOT DOWNLOAD_ROOT BACKUP_DIR ARIA2_RPC_DIR FILE_VERSION_DIR MEDIA_UPLOAD_TMP_DIR MEDIA_THUMB_CACHE_DIR IMAGE_UPLOAD_DIR VCH_STORAGE_ROOT
node() {
  case "$1" in
    --input-type=module|-e) command node --require "$FIXTURE/platform.cjs" "$@" ;;
    deploy/check-upgrade-migrations.mjs|scripts/release-migrate.mjs)
      [[ -s "$1" && -s node_modules/.prisma/client/index.js && -s dist/seed.js && ! -f .env.local &&
        "$DATABASE_URL" == postgresql://fixture/installed ]] || exit 29
      echo "\${*//"$APP_DIR"/\\$APP_DIR}" >> "$LOG"
      [[ "$1" != scripts/release-migrate.mjs || "$FAIL_MIGRATE" != 1 ]] ;;
    *) command node "$@" ;;
  esac
}
npm() {
  echo "npm $*" >> "$LOG"
  [[ "$*" == "run prisma:deploy" && -s prisma/migrations/001/migration.sql && "$DATABASE_URL" == postgresql://fixture/installed ]]
}
systemctl() {
  if [[ "$1" != show ]]; then echo "systemctl $*" >> "$LOG"
  elif [[ "$4" == LoadState ]]; then echo loaded
  elif [[ "$2" == *-next.service ]]; then echo active
  else echo inactive
  fi
}
curl() { [[ "$FAIL_HEALTH" != 1 ]]; }
flock() { :; }
chown() { :; }
mktemp() {
  if [[ "$*" == "-d /var/tmp/vch-build."* ]]; then command mktemp -d "$FIXTURE/build.XXXXXXXX"; else command mktemp "$@"; fi
}
`;

function run(script: string, env: Record<string, string> = {}) {
  const result = spawnSync(bash, ["-c", host + script], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: {
      ...process.env, APP_SLUG: "vcontrolhub", SERVICE_PREFIX: "vcontrolhub", SKIP_BUILD: "0", SKIP_DB_SETUP: "0",
      SKIP_SEED: "0", SKIP_RESTART: "0", FAIL_HEALTH: "0", FAIL_MIGRATE: "0", ...env,
    },
  });
  if (result.error) throw result.error;
  return { code: result.status, output: result.stdout + result.stderr };
}

const builder = `
prepare_build_directory() { :; }
as_release_builder() { "$@"; }
`;
const install = `
export DESTDIR=/tmp/vch-render INSTALL_SYSTEMD_UNITS=1 SKIP_RESTART=1 SKIP_SYSTEMD=1
source bundle/deploy/install.sh
` + builder + `
resolve_node_tool() { echo node; }
init_instance_state() { INSTANCE_STATE_DIR="$FIXTURE"; }
create_data_dir() { mkdir -p "$1"; }
sync_installer_env_overrides() { :; }
auto_generate_env_secrets() { :; }
setup_postgres() { :; }
validate_env() { :; }
create_runtime_dirs() { :; }
install() { mkdir -p "\${!#}"; }
create_runtime_env_file() { :; }
install_systemd() { :; }
install_caddy() { :; }
install_apache() { :; }
restart_services() { [[ "$FAIL_HEALTH" != 1 ]]; }
main`;
const upgrade = "source bundle/deploy/upgrade.sh\n" + builder + "main";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vch-prebuilt-"));
  await put("calls", "");
  // Git Bash can exercise these paths on Windows with a Linux host report.
  await put("platform.cjs", `
if (process.platform !== "linux") {
  Object.defineProperty(process, "platform", { value: "linux" });
  process.report.getReport = () => ({ header: { glibcVersionRuntime: "2.35" } });
}
`);
  for (const file of ["install.sh", "upgrade.sh", "package.sh", "runtime-assets.mjs", "check-node-version.mjs", "lib/release-directories.txt",
    "lib/release-paths.sh", "lib/listen-address.sh", "lib/quick-service-paths.sh", "lib/common.sh", "lib/render-host.sh", "lib/runtime-secrets.sh"]) {
    const source = (await readFile(path.join("deploy", file), "utf8")).replaceAll("\r\n", "\n");
    await put("bundle/deploy/" + file, source.replace(/^main "\$@"$/m, ""));
  }
  const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
  for (const file of [...runtimeAssets(scripts), ".next/server/app/page.js", ".next/static/main.js", "node_modules/.bin/prisma",
    "prisma/migrations/001/migration.sql", "next.config.ts", "package-lock.json", "public/file",
    "deploy/systemd/vcontrolhub-next.service.example"]) {
    await put("bundle/" + file);
  }
  await put("bundle/package.json", JSON.stringify({ name: "vcontrolhub", version: "1.2.3", scripts }));
  await put("bundle/deploy/env.production.example", database);
  const result = run("source bundle/deploy/package.sh\nprebuilt_manifest write bundle", {
    NEXT_PUBLIC_APP_TIME_ZONE: "UTC", AUTH_SESSION_SECRET: "private-test-value",
  });
  expect(result.code, result.output).toBe(0);
});

afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

// The release migration runs the preflight, snapshot, migrations and seed itself.
const migrate = "scripts/release-migrate.mjs --pre-migrate-backup --seed --backup-dir $APP_DIR/backups";

it("packages a versioned Linux tarball with production dependencies and regenerates Prisma after pruning", async () => {
  await put("bundle/node_modules/@prisma/client/package.json", '{"main":"index.js"}');
  await put("bundle/node_modules/@prisma/client/index.js", "exports.PrismaClient = class {};");
  const result = run(`
export OUTPUT_DIR="$FIXTURE/output" APP_VERSION=1.2.3
git() {
  [[ "$*" == "archive --format=tar HEAD" ]] || exit 24
  tar -C "$FIXTURE/bundle" -cf - .
}
npm() {
  echo "npm $*" >> "$LOG"
  case "$*" in
    'ci --include=dev'*) mkdir -p node_modules/dev-only ;;
    'run prisma:generate') echo generated > node_modules/.prisma/client/index.js ;;
    'run build') mkdir -p .next/cache ;;
    'run build:runtime') echo rebuilt > dist/server.js ;;
    'prune --omit=dev'*) rm -rf node_modules/dev-only node_modules/.prisma/client/index.js ;;
    *) exit 25 ;;
  esac
}
export -f git npm node
bash bundle/deploy/package.sh --prebuilt
`);
  expect(result.code, result.output).toBe(0);
  const name = "vcontrolhub-v1.2.3-linux-" + process.arch + "-glibc-node" + process.versions.node.split(".")[0];
  expect(await readdir(path.join(root, "output"))).toEqual([name + ".tar.gz"]);
  const check = run(`
tar -xzf "output/$NAME.tar.gz"
source bundle/deploy/package.sh
prebuilt_manifest verify "$NAME"
[[ ! -e "$NAME/.next/cache" && ! -e "$NAME/node_modules/dev-only" ]]
`, { NAME: name });
  expect(check.code, check.output).toBe(0);
  expect((await read(name + "/node_modules/.prisma/client/index.js")).trim()).toBe("generated");
  expect((await read(name + "/dist/server.js")).trim()).toBe("rebuilt");
}, 60_000);

it.each(["scripts/run-tool.mjs", "dist/reset-2fa.js"])("refuses to package a release without %s", async file => {
  await rm(path.join(root, "bundle", file));
  const result = run("source bundle/deploy/package.sh\nprebuilt_manifest write bundle");
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("Missing release artifact: " + file);
});

it("ships versioned public assumptions and hashes the generated client, runtime and migrations", async () => {
  const raw = await read(manifestPath);
  const manifest = JSON.parse(raw);
  expect(manifest).toMatchObject({
    platform: "linux", arch: process.arch, libc: "glibc", version: "1.2.3",
    nodeMajor: Number(process.versions.node.split(".")[0]), nodeAbi: process.versions.modules,
    publicBuildEnv: { NEXT_PUBLIC_APP_TIME_ZONE: "UTC" },
  });
  expect(raw).not.toContain("private-test-value");
  for (const file of ["dist/server.js", "node_modules/.prisma/client/index.js", ".next/BUILD_ID", "prisma/migrations/001/migration.sql"]) {
    expect(manifest.sha256[file]).toMatch(/^[a-f0-9]{64}$/);
  }
});

it("copies all prebuilt trees and runs the release migration from the staged release on fresh SKIP_BUILD=1", async () => {
  const result = run(install, { SKIP_BUILD: "1" });
  expect(result.code, result.output).toBe(0);
  expect((await read("calls")).trim().split("\n")).toEqual(["deploy/check-upgrade-migrations.mjs", migrate]);
  for (const file of ["dist/server.js", ".next/BUILD_ID", "node_modules/.prisma/client/index.js", "prisma/migrations/001/migration.sql"]) {
    expect(await read("app/" + file)).toBe("candidate");
  }
  expect(await read("app/.env.local")).toBe(database);
}, 30_000);

it("honors SKIP_SEED independently of --prebuilt", async () => {
  const result = run(install + " --prebuilt", { SKIP_SEED: "1" });
  expect(result.code, result.output).toBe(0);
  expect((await read("calls")).trim().split("\n")).toEqual(["deploy/check-upgrade-migrations.mjs", "scripts/release-migrate.mjs --pre-migrate-backup --backup-dir $APP_DIR/backups"]);
}, 30_000);

it("installs an archive in place without consuming its source trees", async () => {
  const result = run(install.replace("source bundle/deploy/install.sh", [
    'export APP_DIR="$PWD/bundle" ENV_FILE="$PWD/bundle/.env.local"', "source bundle/deploy/install.sh",
  ].join("\n")));
  expect(result.code, result.output).toBe(0);
  for (const file of ["package.json", ".next/BUILD_ID", "dist/server.js", "scripts/run-tool.mjs", "node_modules/.prisma/client/index.js"]) {
    expect(await read("bundle/" + file)).toBeTruthy();
  }
  expect(await read("bundle/.env.local")).toBe(database);
}, 30_000);

it("restores source, compiled code and installed data together after a failed reinstall", async () => {
  await installed();
  await put("app/package.json", '{"name":"vcontrolhub","version":"old"}');
  await put("app/deploy/install.sh", "old installer");
  await put("app/deploy/systemd/vcontrolhub-next.service.example", "old unit template");
  await put("app/.git/HEAD", "installed checkout");
  await put("app/scripts/run-tool.mjs", "old tool");
  const result = run(install, { FAIL_HEALTH: "1" });
  expect(result.code, result.output).toBe(1);
  expect(await read("calls")).toContain(migrate);
  expect(await read("app/deploy/install.sh")).toBe("old installer");
  expect(await read("app/scripts/run-tool.mjs")).toBe("old tool");
  expect(await read("app/dist/server.js")).toBe("previous");
  expect(await read("app/storage/tenant")).toBe("preserved");
  expect(await read("app/.git/HEAD")).toBe("installed checkout");
  expect(await read("app/.env.local")).toBe(installedEnv);
  expect(await readdir(path.join(root, "app"))).not.toContain("prebuilt-manifest.json");
}, 30_000);

async function installed() {
  await put("app/.env.local", installedEnv);
  await put("app/storage/tenant", "preserved");
  for (const file of [".next/BUILD_ID", "dist/server.js", "node_modules/.prisma/client/index.js"]) await put("app/" + file, "previous");
}

it.each([false, true])("auto-detects an extracted upgrade and preserves state across health failure=%s", async failed => {
  await installed();
  const result = run(upgrade, { FAIL_HEALTH: failed ? "1" : "0" });
  expect(result.code, result.output).toBe(failed ? 1 : 0);
  const calls = (await read("calls")).trim().split("\n");
  // The preflight runs again before any unit stops; the release migration applies after they stopped.
  expect(calls.filter(call => !call.startsWith("systemctl"))).toEqual(["deploy/check-upgrade-migrations.mjs", migrate]);
  expect(calls[1]).toBe("systemctl stop vcontrolhub-next.service");
  expect(await read("app/storage/tenant")).toBe("preserved");
  expect(await read("app/.env.local")).toBe(installedEnv);
  for (const file of [".next/BUILD_ID", "dist/server.js", "node_modules/.prisma/client/index.js"]) {
    expect(await read("app/" + file)).toBe(failed ? "previous" : "candidate");
  }
  if (failed) {
    expect(calls.at(-1)).toBe("systemctl start vcontrolhub-next.service");
  } else {
    const [archive] = await readdir(path.join(root, "app/dist.releases"));
    expect(await read("app/dist.releases/" + archive + "/dist/server.js")).toBe("previous");
  }
}, 30_000);

it("restores the previous service when the release migration fails", async () => {
  await installed();
  const result = run(upgrade, { FAIL_MIGRATE: "1" });
  expect(result.code, result.output).not.toBe(0);
  expect((await read("calls")).trim().split("\n").slice(-2)).toEqual([migrate, "systemctl start vcontrolhub-next.service"]);
  expect(await read("app/dist/server.js")).toBe("previous");
}, 30_000);

it.each(["arch", "libc", "nodeMajor", "nodeAbi"])("rejects incompatible %s before install or upgrade cutover", async key => {
  const manifest = JSON.parse(await read(manifestPath));
  manifest[key] = "incompatible";
  await put(manifestPath, JSON.stringify(manifest));
  if (key !== "arch") await installed();
  const result = run(key === "arch" ? install : upgrade + " --prebuilt");
  expect(result.code).not.toBe(0);
  expect(result.output).toContain(key + " mismatch");
  if (key !== "arch") expect(await read("app/dist/server.js")).toBe("previous");
  expect(await read("calls")).toBe("");
});

it("rejects changed migration SQL before stopping services", async () => {
  await installed();
  await put("bundle/prisma/migrations/001/migration.sql", "changed");
  const result = run(upgrade);
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("SHA-256 mismatch: prisma/migrations/001/migration.sql");
  expect(await read("calls")).toBe("");
});

it("rejects release data colliding with an installed relative path before stopping services", async () => {
  await installed();
  await put("app/.env.local", installedEnv + "STORAGE_ROOT=./tenant\n");
  await put("app/tenant/body", "preserved");
  await put("bundle/tenant/body", "packaged");
  const result = run(upgrade);
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("Persistent path overlaps release source: tenant");
  expect(await read("app/tenant/body")).toBe("preserved");
  expect(await read("calls")).toBe("");
});

it("warns when available RAM is below the source build heap", () => {
  const result = run(`
source bundle/deploy/package.sh
warn() { echo "$*"; }
node() { echo 1024; }
unset NODE_OPTIONS VCONTROLHUB_BUILD_HEAP_MB
check_build_memory
`);
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain("1024 MiB RAM available for next build (heap 4096 MiB)");
  expect(result.output).toContain("--prebuilt");
});
