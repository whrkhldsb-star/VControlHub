// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const program = [".next/BUILD_ID", "dist/server.js", "dist/worker.js", "dist/ssh-ws-proxy.js", "node_modules/marker"];
const stop = ["systemctl stop vch-next.service", "systemctl stop vch-worker.service"];
const startAgain = "systemctl start vch-next.service vch-worker.service";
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
  const buildApp = installer.slice(installer.indexOf("build_app() {"), installer.indexOf("create_runtime_env_file() {"));
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    'ROOT=$PWD APP_DIR=$PWD/app SOURCE_DIR=$PWD/source ENV_FILE=$PWD/app/.env.local calls=$PWD/calls',
    `source "${path.resolve("deploy/lib/release-paths.sh").replaceAll("\\", "/")}"`,
    'log() { :; }', 'warn() { echo "warn $*" >> "$calls"; }', 'fail() { echo "$*" >&2; exit 1; }',
    "load_install_settings() { :; }", "check_build_memory() { :; }", "have_cmd() { :; }", "install() { :; }", "chmod() { :; }",
    'mktemp() { command mktemp -d "$ROOT/stage.XXXXXXXX"; }', 'cleanup_build_stage() { rm -rf -- "$1"; }',
    'prepare_release_inputs() { if [[ $SKIP_BUILD == 1 ]]; then cp -a -- "$1/node_modules" "$1/dist" "$2/"; fi; }',
    'as_release_builder() { "$@"; }', 'with_public_build_env() { shift 2; "$@"; }',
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
    'systemctl() { case $1 in list-unit-files|is-active) return 0 ;; *) echo "systemctl $*" >> "$calls" ;; esac; }',
    buildApp,
    "build_app",
  ].join("\n")], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, SKIP_BUILD: prebuilt ? "1" : "0", SKIP_DB_SETUP: "0", SKIP_PACKAGES: "1", SKIP_SYSTEMD: "0", DESTDIR: "", SERVICE_PREFIX: "vch", APP_USER: "app", FAIL_AT: failAt },
  });
  const calls = existsSync(path.join(root, "calls")) ? (await readFile(path.join(root, "calls"), "utf8")).trim().split("\n") : [];
  return { status: result.status, output: result.stdout + result.stderr, calls, live: (await readFile(path.join(root, "app/.next/BUILD_ID"), "utf8")).trim() };
}

describe("install.sh over an installation whose services are running", () => {
  it("stops the services only once the new program is built, and replaces the program only after the migration", async () => {
    const result = await reinstall();
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([...build, ...stop, "migrate under the old program"]);
    expect(result.live).toBe("new");
  });

  it("leaves the services running when the build fails", async () => {
    const result = await reinstall({ failAt: "build" });
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual(build.slice(0, 3));
    expect(result.live).toBe("old");
  });

  it.each([false, true])("starts the stopped services again, on the old program, when the migration fails (prebuilt %s)", async prebuilt => {
    const result = await reinstall({ prebuilt, failAt: "migrate" });
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([...(prebuilt ? [] : build), ...stop, "migrate under the old program", expect.stringMatching(/^warn Installation failed before the new program was in place/), startAgain]);
    expect(result.live).toBe("old");
  });

  it("puts a prebuilt release's program in place after its migration", async () => {
    const result = await reinstall({ prebuilt: true });
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual([...stop, "migrate under the old program"]);
    expect(result.live).toBe("new");
  });
});
