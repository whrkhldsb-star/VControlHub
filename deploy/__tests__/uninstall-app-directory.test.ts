// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

// The data directories are removed earlier, by the installation's own inventory.
const data = new Set(["backups", "downloads", "logs", "storage", "tmp", "uploads"]);

it("removes every path of the release and what builds and upgrades leave, so the application directory goes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vch-uninstall-app-"));
  roots.push(root);
  const app = path.join(root, "app");
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const top = new Set(tracked.map(file => file.split("/")[0]!).filter(name => !data.has(name)));
  for (const name of top) {
    if (tracked.includes(name)) await mkdir(app, { recursive: true }).then(() => writeFile(path.join(app, name), name));
    else await mkdir(path.join(app, name, "nested"), { recursive: true });
  }
  // What a build, a prebuilt package and the upgrades it replaced leave next to the release.
  for (const dir of [".next/server", "dist", "node_modules/pkg", "dist.releases/.vch-upgrade.abcdefgh/node_modules", ".git/objects"]) await mkdir(path.join(app, dir), { recursive: true });
  await writeFile(path.join(app, "prebuilt-manifest.json"), "{}");
  await writeFile(path.join(app, ".env.local"), "DATABASE_URL=postgresql://app@127.0.0.1/app\n");
  await mkdir(path.join(app, "deploy/lib"), { recursive: true });
  await writeFile(path.join(app, "deploy/lib/release-directories.txt"), await readFile("deploy/lib/release-directories.txt", "utf8"));
  await mkdir(path.join(app, "deploy/systemd"), { recursive: true });
  await writeFile(path.join(app, "deploy/install.sh"), "");
  await writeFile(path.join(app, "deploy/systemd/vcontrolhub-next.service.example"), "");

  const script = await readFile("deploy/uninstall.sh", "utf8");
  const cleanup = script.slice(script.indexOf("cleanup_app_directory() ("), script.indexOf("remove_quick_service_containers\n"));
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    "APP_DIR=$PWD/app ENV_FILE=$PWD/app/.env.local",
    'warn() { echo "warn $*"; }', 'fail() { echo "fail $*"; exit 1; }',
    "refuse_mounted_paths() { :; }", "contains_retained_data() { return 1; }", 'normalize_path() { realpath -m -- "$1"; }',
    cleanup,
    "cleanup_app_directory",
  ].join("\n")], { cwd: root, encoding: "utf8", timeout: 60_000 });

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).not.toContain("Retaining");
  expect(existsSync(app)).toBe(false);
});

it("finishes the uninstall, keeping the account, when APP_USER is not the installer's own", async () => {
  // root as APP_USER made the uninstall fail after it had removed everything, before its residual checks and
  // before it removed the installation's state.
  const root = await mkdtemp(path.join(tmpdir(), "vch-uninstall-user-"));
  roots.push(root);
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "state/database"), "local");
  const script = await readFile("deploy/uninstall.sh", "utf8");
  const call = "\ncleanup_app_directory\n";
  const ending = script.slice(script.indexOf(call) + call.length);
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    "APP_USER=root APP_DIR=/opt/VControlHub INSTANCE_STATE_DIR=$PWD/state docker_instance_label= units=(vcontrolhub-next.service)",
    'log() { echo "log $*"; }', 'warn() { echo "warn $*"; }', 'fail() { echo "fail $*"; exit 1; }',
    "id() { :; }", "getent() { echo root:x:0:0:root:/root:/bin/bash; }", 'userdel() { echo "userdel $*"; }',
    "systemctl() { :; }", 'normalize_path() { printf "%s" "$1"; }',
    ending,
  ].join("\n")], { cwd: root, encoding: "utf8", timeout: 30_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("warn APP_USER=root is not an installer-owned system user");
  expect(result.stdout).not.toContain("userdel");
  expect(result.stdout).toContain("log Complete uninstall verified for installer-owned resources.");
  expect(existsSync(path.join(root, "state"))).toBe(false);
});
