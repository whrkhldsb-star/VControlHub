// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const program = [".next/BUILD_ID", "dist/server.js", "dist/worker.js", "dist/ssh-ws-proxy.js", "node_modules/marker"];
const services = "vch-backup.timer vch-next.service vch-worker.service vch-ssh-ws.service vch-aria2.service";
const stop = "systemctl stop " + services;
const startAgain = "systemctl start " + services;
const migration = "migrate under the old program";
const build = ["npm ci --include=dev", "npm run prisma:generate", "npm run build", "npm run build:runtime"];

/** Runs install.sh's build_app over an installation whose services run; npm, systemctl and the migration are fixtures. */
async function reinstall({ prebuilt = false, failAt = "" } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-reinstall-"));
  roots.push(root);
  for (const [dir, version] of [["app", "old"], ["source", "new"]] as const) {
    for (const name of program) {
      await mkdir(path.dirname(path.join(root, dir, name)), { recursive: true });
      await writeFile(path.join(root, dir, name), version);
    }
  }
  const installer = await readFile("deploy/install.sh", "utf8");
  const buildApp = installer.slice(installer.indexOf("prepare_install_candidate() {"), installer.indexOf("create_runtime_env_file() {"))
    .replace("save_installed_units /etc/systemd/system", 'save_installed_units "$ROOT/units"');
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    'ROOT=$PWD APP_DIR=$PWD/app SOURCE_DIR=$PWD/source ENV_FILE=$PWD/app/.env.local RUNTIME_ENV_FILE=$PWD/app/.env.runtime calls=$PWD/calls DEPLOY_LOCK=$PWD/deploy.lock',
    `source "${path.resolve("deploy/lib/release-paths.sh").replaceAll("\\", "/")}"`,
    `source "${path.resolve("deploy/lib/render-host.sh").replaceAll("\\", "/")}"`,
    'log() { :; }', 'warn() { echo "warn $*" >&2; }', 'fail() { echo "$*" >&2; exit 1; }',
    "load_install_settings() { :; }", "check_build_memory() { :; }", "have_cmd() { :; }", "install() { :; }", "chmod() { :; }",
    'mktemp() { command mktemp -d "$ROOT/stage.XXXXXXXX"; }', 'cleanup_build_stage() { if [[ -n $1 ]]; then rm -rf -- "$1"; fi; }',
    'flock() { [[ $FAIL_AT != locked ]]; }',
    'cp() { if [[ $FAIL_AT == copy && ${!#} == "$candidate/" ]]; then return 1; fi; command cp "$@"; }',
    'mv() { if [[ $FAIL_AT == publish && $3 == "$candidate/node_modules" ]]; then return 1; fi; command mv "$@"; }',
    'prepare_release_inputs() { if [[ $SKIP_BUILD == 1 ]]; then cp -a -- "$1/node_modules" "$1/dist" "$2/"; fi; }',
    'as_release_builder() { "$@"; }', 'with_public_build_env() { shift 2; "$@"; }',
    'with_install_env() { [[ $FAIL_AT != preflight ]]; }',
    'npm() {',
    '  echo "npm $*" >> "$calls"',
    '  [[ ${1}${2:-} != *"$FAIL_AT" || -z $FAIL_AT ]] || return 1',
    '  case "$*" in',
    '    ci*) mkdir -p node_modules && echo new > node_modules/marker ;;',
    '    "run build") mkdir -p .next && echo new > .next/BUILD_ID ;;',
    '    "run build:runtime") mkdir -p dist && for f in server worker ssh-ws-proxy; do echo new > "dist/$f.js"; done ;;',
    '  esac',
    '}',
    'apply_release_migrations() { echo "migrate under the $(cat "$APP_DIR/.next/BUILD_ID") program" >> "$calls"; [[ $FAIL_AT != migrate ]]; }',
    'systemctl() {',
    '  if [[ $1 == is-enabled ]]; then [[ $3 == vch-next.service || ( $3 == vch-worker.service && -f $ROOT/worker.enabled ) ]]',
    '  elif [[ $1 == enable ]]; then touch "$ROOT/worker.enabled"; return 1',
    '  elif [[ $1 != show ]]; then echo "systemctl $*" >> "$calls"; [[ $1 != stop || $FAIL_AT != stop ]]',
    '  elif [[ $FAIL_AT == fresh && $4 == LoadState ]]; then echo not-found; return 4',
    '  elif [[ $FAIL_AT == fresh ]]; then return 4',
    '  elif [[ $4 == LoadState ]]; then echo loaded',
    '  elif [[ $2 == vch-backup.service && $FAIL_AT != backup ]]; then echo inactive',
    '  else echo active; fi',
    '}',
    buildApp,
    'if [[ $FAIL_AT == restore ]]; then touch "$APP_DIR/.restore.lock"; fi',
    'if [[ $FAIL_AT == interrupted ]]; then touch "$APP_DIR/.restore-files.jsonl"; fi',
    'begin_deployment "$SERVICE_PREFIX"',
    'install_source=$APP_DIR',
    'INSTANCE_STATE_DIR=$ROOT',
    'mkdir -p "$ROOT/units"',
    'echo old > "$ROOT/units/vch-next.service"',
    'echo old > "$RUNTIME_ENV_FILE"',
    'echo old > "$ENV_FILE"',
    'command chmod 640 "$ENV_FILE"',
    'echo old > "$APP_DIR/prebuilt-manifest.json"',
    'echo local > "$INSTANCE_STATE_DIR/database"',
    'save_install_settings',
    'echo external > "$INSTANCE_STATE_DIR/database"',
    'echo new > "$ENV_FILE"',
    'command chmod 600 "$ENV_FILE"',
    "build_app",
    'if [[ $FAIL_AT == health || $FAIL_AT == enable ]]; then',
    '  runtime_written=1 units_written=1 started_new=1',
    '  echo new > "$RUNTIME_ENV_FILE"',
    '  echo new > "$ROOT/units/vch-next.service"',
    '  echo new > "$ROOT/units/vch-backup.timer"',
    '  if [[ $FAIL_AT == enable ]]; then enable_installed_units; fi',
    '  exit 1',
    'fi',
    'cutover=0 restore_settings=0',
  ].join("\n")], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, SKIP_BUILD: prebuilt ? "1" : "0", SKIP_DB_SETUP: "0", SKIP_PACKAGES: "1", SKIP_SYSTEMD: "0", DESTDIR: "", SERVICE_PREFIX: "vch", APP_USER: "app", FAIL_AT: failAt },
  });
  const calls = existsSync(path.join(root, "calls")) ? (await readFile(path.join(root, "calls"), "utf8")).trim().split("\n") : [];
  const versions = await Promise.all(program.map(name => readFile(path.join(root, "app", name), "utf8")));
  const live = [...new Set(versions.map(version => version.trim()))].join(",");
  return { root, status: result.status, output: result.stdout + result.stderr, calls, live };
}

async function expectPreviousSettings(root: string) {
  const env = path.join(root, "app/.env.local");
  expect((await readFile(env, "utf8")).trim()).toBe("old");
  if (process.platform !== "win32") expect((await stat(env)).mode & 0o777).toBe(0o640);
  expect((await readFile(path.join(root, "app/prebuilt-manifest.json"), "utf8")).trim()).toBe("old");
  expect((await readFile(path.join(root, "database"), "utf8")).trim()).toBe("local");
}

describe("install.sh over an installation whose services are running", () => {
  it("stops the services only once the new program is built, and replaces the program only after the migration", async () => {
    const result = await reinstall();
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([...build, stop, migration]);
    expect(result.live).toBe("new");
    expect(existsSync(path.join(result.root, "app/prebuilt-manifest.json"))).toBe(false);
    expect((await readFile(path.join(result.root, "app/.env.local"), "utf8")).trim()).toBe("new");
  });

  it("accepts a fresh system when systemctl reports missing units with a failed exit code", async () => {
    const result = await reinstall({ failAt: "fresh" });
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([...build, migration]);
    expect(result.live).toBe("new");
  });

  it.each(["locked", "restore", "interrupted"])("refuses to start when a concurrent operation is %s", async failAt => {
    const result = await reinstall({ failAt });
    expect(result.status, result.output).toBe(75);
    expect(result.calls).toEqual([]);
    expect(result.live).toBe("old");
  });

  it.each(["build", "copy", "preflight"])("leaves the services running when %s fails", async failAt => {
    const result = await reinstall({ failAt });
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual(failAt === "build" ? build.slice(0, 3) : build);
    expect(result.live).toBe("old");
    await expectPreviousSettings(result.root);
  });

  it.each(["stop", "backup"])("resumes the previous services before migration on %s failure", async failAt => {
    const result = await reinstall({ failAt });
    expect(result.status).not.toBe(0);
    expect(result.calls, result.output).toEqual([...build, stop, startAgain]);
    expect(result.live).toBe("old");
  });

  it.each([false, true])("starts the stopped services again, on the old program, when the migration fails (prebuilt %s)", async prebuilt => {
    const result = await reinstall({ prebuilt, failAt: "migrate" });
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([...(prebuilt ? [] : build), stop, migration, startAgain]);
    expect(result.live).toBe("old");
  });

  it.each(["publish", "health"])("restores every old program tree after %s failure", async failAt => {
    const result = await reinstall({ failAt });
    expect(result.status).not.toBe(0);
    expect(result.calls, result.output).toEqual([...build, stop, migration, ...(failAt === "health" ? [stop, "systemctl daemon-reload"] : []), startAgain]);
    expect(result.live).toBe("old");
    expect((await readFile(path.join(result.root, "app/.env.runtime"), "utf8")).trim()).toBe("old");
    await expectPreviousSettings(result.root);
    expect((await readFile(path.join(result.root, "units/vch-next.service"), "utf8")).trim()).toBe("old");
    expect(existsSync(path.join(result.root, "units/vch-backup.timer"))).toBe(false);
  });

  it("reverts only the newly enabled services after a partial enablement failure", async () => {
    const result = await reinstall({ failAt: "enable" });
    expect(result.status).not.toBe(0);
    expect(result.calls, result.output).toEqual([...build, stop, migration, stop, "systemctl disable vch-worker.service", "systemctl daemon-reload", startAgain]);
    expect(result.live).toBe("old");
  });

  it("puts a prebuilt release's program in place after its migration", async () => {
    const result = await reinstall({ prebuilt: true });
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([stop, migration]);
    expect(result.live).toBe("new");
  });
});
