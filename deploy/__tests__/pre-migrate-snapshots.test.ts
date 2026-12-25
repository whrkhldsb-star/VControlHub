// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(files: Record<string, string[]>) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-pre-migrate-"));
  roots.push(root);
  for (const [dir, names] of Object.entries(files)) {
    await mkdir(path.join(root, dir), { recursive: true });
    for (const name of names) await writeFile(path.join(root, dir, name), name);
  }
  return root;
}

/** Runs package.sh's snapshot helpers as the installers source them, with the host's ownership calls stubbed. */
function helpers(root: string, script: string, installer = path.resolve("deploy/package.sh")) {
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    "FIXTURE=$PWD",
    'mktemp() { command mktemp -d "$FIXTURE/.vch-publish.XXXXXXXX"; }',
    'log() { echo "log $*"; }', 'warn() { echo "warn $*"; }', "chown() { :; }",
    `source "${installer.replaceAll("\\", "/")}"`,
    script,
  ].join("\n")], { cwd: root, encoding: "utf8", timeout: 30_000 });
  return { status: result.status, output: result.stdout + result.stderr };
}

const snapshot = "pre-migrate-20261213T080910Z.sql.gz";

async function migrate(root: string, setup = "") {
  const installer = path.join(root, "package.sh");
  const source = await readFile("deploy/package.sh", "utf8");
  await writeFile(installer, source.replaceAll("${EUID}", "0"));
  return helpers(root, [
    'APP_USER="$(id -un)" APP_DIR="$PWD/app" ENV_FILE="$PWD/env" BACKUP_DIR="$PWD/var/lib/vcontrolhub/backups"',
    "load_install_settings() { :; }",
    'require_maintenance_path() { echo "unexpected maintenance check: $1"; return 1; }',
    "as_release_builder() {",
    '  [[ ${SKIP_PRE_MIGRATE_BACKUP:-false} != true ]] || return 0',
    '  local output=${!#}',
    '  mkdir -- "$output"',
    `  echo archive > "$output/${snapshot}"`,
    "}",
    setup,
    "apply_release_migrations build",
  ].join("\n"), installer);
}

describe("pre-migration snapshots an installer publishes for the release builder", () => {
  it("publishes beneath the app-owned /var/lib/vcontrolhub parent", async () => {
    const root = await fixture({ build: [], "var/lib/vcontrolhub/backups": [] });
    const result = await migrate(root);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("unexpected maintenance check");
    expect(await readFile(path.join(root, "var/lib/vcontrolhub/backups", snapshot), "utf8")).toBe("archive\n");
  });

  it.each(["SKIP_PRE_BACKUP=1", "SKIP_PRE_MIGRATE_BACKUP=true", "as_release_builder() { :; }", 'as_release_builder() { mkdir -- "${!#}"; }'])(
    "does not stage or inspect backups when no dump is written (%s)", async setup => {
      const root = await fixture({ build: [] });
      const result = await migrate(root, `mktemp() { exit 81; }\n${setup}`);
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toContain("unexpected maintenance check");
      expect(existsSync(path.join(root, "var"))).toBe(false);
    },
  );

  it("fails the migration step and retains the private snapshot when cross-device publication fails", async () => {
    const root = await fixture({ build: [], "var/lib/vcontrolhub/backups": ["pre-upgrade-20260101T010101Z.sql.gz"] });
    const result = await migrate(root, 'ln() { return 1; }\npython3() { echo "copy failed"; return 1; }');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("copy failed");
    expect(result.output).toContain("Snapshot retained at");
    expect(result.output).not.toContain("log Database snapshot");
    const stage = (await readdir(root)).find(entry => entry.startsWith(".vch-publish."))!;
    expect(await readFile(path.join(root, stage, snapshot), "utf8")).toBe("archive\n");
    expect(await readdir(path.join(root, "var/lib/vcontrolhub/backups"))).toEqual(["pre-upgrade-20260101T010101Z.sql.gz"]);
  });

  it.skipIf(process.platform !== "linux")("publishes a complete private snapshot across mounts without replacing an existing backup", async () => {
    const root = await fixture({ scratch: [snapshot] });
    const backups = await mkdtemp("/dev/shm/vch-backups-");
    roots.push(backups);
    const publish = () => helpers(root, `ln() { return 1; }\npublish_pre_migrate_snapshots scratch "${backups}" 5`);
    const result = publish();
    expect(result.status, result.output).toBe(0);
    const target = path.join(backups, snapshot);
    expect(await readFile(target, "utf8")).toBe(snapshot);
    const info = await stat(target);
    expect(info.mode & 0o777).toBe(0o600);
    expect(info.uid).toBe((await stat(backups)).uid);
    await mkdir(path.join(root, "scratch"));
    await writeFile(path.join(root, "scratch", snapshot), "collision");
    expect(publish().status).toBe(1);
    expect(await readFile(target, "utf8")).toBe(snapshot);
  });

  it("keeps the newest snapshots by their timestamps, counting the dumps earlier upgrades named pre-upgrade-*", async () => {
    const root = await fixture({ backups: [
      "pre-migrate-20261101T000000Z.sql.gz", "pre-upgrade-20261102T000000Z.sql.gz", "pre-migrate-20261103T000000Z.sql.gz",
      "pre-upgrade-20261104T000000Z.sql.gz", "vcontrolhub_20261101_000000.sql.gz", "pre-upgrade-latest.sql.gz", "notes.txt",
    ] });
    expect(helpers(root, "prune_pre_migrate_snapshots backups 2")).toMatchObject({ status: 0 });
    expect((await readdir(path.join(root, "backups"))).sort()).toEqual([
      "notes.txt", "pre-migrate-20261103T000000Z.sql.gz", "pre-upgrade-20261104T000000Z.sql.gz",
      "pre-upgrade-latest.sql.gz", "vcontrolhub_20261101_000000.sql.gz",
    ]);
    // Not a number means the default of five; never fewer than one.
    expect(helpers(root, "prune_pre_migrate_snapshots backups many")).toMatchObject({ status: 0 });
    expect(await readdir(path.join(root, "backups"))).toHaveLength(5);
    expect(helpers(root, "prune_pre_migrate_snapshots backups 0")).toMatchObject({ status: 0 });
    expect((await readdir(path.join(root, "backups"))).filter(name => /^pre-(migrate|upgrade)-\d/.test(name))).toEqual(["pre-upgrade-20261104T000000Z.sql.gz"]);
  });

  it.each(["20261213T080910Z", "20271213T080910Z"])("protects the new snapshot against an upgrade dated %s", async stamp => {
    const root = await fixture({ backups: [`pre-upgrade-${stamp}.sql.gz`], scratch: [snapshot] });
    const result = helpers(root, "publish_pre_migrate_snapshots scratch backups 1");
    expect(result.status, result.output).toBe(0);
    expect(await readdir(path.join(root, "backups"))).toEqual([snapshot]);
    expect(await readFile(path.join(root, "backups", snapshot), "utf8")).toBe(snapshot);
  });

  it("retains the staged copy if the published dump disappears during pruning", async () => {
    const root = await fixture({ backups: [], scratch: [snapshot] });
    const result = helpers(root, 'prune_pre_migrate_snapshots() { rm -- "$1/$3"; }\npublish_pre_migrate_snapshots scratch backups 1');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("Snapshot retained at");
    expect(result.output).not.toContain("log Database snapshot");
  });

  it("moves the builder's snapshot into the backups owner-only, prunes there and removes the private directory", async () => {
    const root = await fixture({
      backups: ["pre-migrate-20261101T000000Z.sql.gz", "pre-upgrade-20261102T000000Z.sql.gz"],
      scratch: ["pre-migrate-20261213T080910Z.sql.gz", "unexpected.txt"],
    });
    const result = helpers(root, [
      'check_private() { [[ $1 == "$FIXTURE"/.vch-publish.*/* && ! -e ${1##*/} ]] || exit 86; }',
      'chown() { check_private "${!#}"; echo "owner set"; }',
      'chmod() { check_private "${!#}"; command chmod "$@"; echo "mode set"; }',
      "publish_pre_migrate_snapshots scratch backups 2",
    ].join("\n"));
    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(/owner set\s+mode set\s+log Database snapshot/);
    expect(result.output).toContain("log Database snapshot taken before the migrations: backups/pre-migrate-20261213T080910Z.sql.gz");
    expect(existsSync(path.join(root, "scratch"))).toBe(false);
    expect(await readdir(root)).toEqual(["backups"]);
    expect((await readdir(path.join(root, "backups"))).sort()).toEqual(["pre-migrate-20261213T080910Z.sql.gz", "pre-upgrade-20261102T000000Z.sql.gz"]);
    if (process.platform !== "win32") expect((await stat(path.join(root, "backups/pre-migrate-20261213T080910Z.sql.gz"))).mode & 0o777).toBe(0o600);
  });

  it.each(["skipped", "empty", "hardlinked", "permission failure", "collision"])("preserves recovery history for a %s snapshot", async scenario => {
    const name = "pre-migrate-20261213T080910Z.sql.gz";
    const history = ["pre-migrate-20261101T000000Z.sql.gz", "pre-upgrade-20261102T000000Z.sql.gz"];
    const root = await fixture({ backups: history, scratch: scenario === "skipped" ? [] : [name] });
    const candidate = path.join(root, "scratch", name);
    if (scenario === "empty") await writeFile(candidate, "");
    if (scenario === "hardlinked") await link(candidate, path.join(root, "other"));
    if (scenario === "collision") {
      history.push(name);
      await writeFile(path.join(root, "backups", name), "original");
    }
    const result = helpers(root, [
      scenario === "permission failure" ? "chmod() { return 1; }" : "",
      "publish_pre_migrate_snapshots scratch backups 1 || echo kept",
    ].join("\n"));
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("log Database snapshot");
    expect((await readdir(path.join(root, "backups"))).sort()).toEqual(history.sort());
    const stage = (await readdir(root)).find(entry => entry.startsWith(".vch-publish."));
    if (scenario === "collision") expect(await readFile(path.join(root, "backups", name), "utf8")).toBe("original");
    if (scenario === "permission failure" || scenario === "collision") {
      expect(await readFile(path.join(root, stage!, name), "utf8")).toBe(name);
    } else expect(stage).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("discards a snapshot entry the builder replaced with a link", async () => {
    const root = await fixture({ backups: [], scratch: [], elsewhere: ["secret"] });
    await symlink(path.join(root, "elsewhere/secret"), path.join(root, "scratch/pre-migrate-20261213T080910Z.sql.gz"));
    const result = helpers(root, "publish_pre_migrate_snapshots scratch backups 5");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("warn Discarded an invalid pre-migration snapshot");
    expect(await readdir(path.join(root, "backups"))).toEqual([]);
    expect(existsSync(path.join(root, "elsewhere/secret"))).toBe(true);
  });

  it("reports where it retained a snapshot when the backup directory is unavailable", async () => {
    const root = await fixture({ scratch: ["pre-migrate-20261213T080910Z.sql.gz"] });
    const result = helpers(root, "publish_pre_migrate_snapshots scratch missing/backups 5 || echo kept");
    expect(result.output).toContain("kept");
    expect(result.output).toContain("Snapshot retained at");
    const stage = (await readdir(root)).find(entry => entry.startsWith(".vch-publish."))!;
    expect(await readFile(path.join(root, stage, snapshot), "utf8")).toBe(snapshot);
  });

  it.each(["mktemp", "mv"] as const)("preserves the build stage snapshot when %s fails before publication", async (failure) => {
    const root = await fixture({ "build/.vch-pre-migrate": [snapshot] });
    const result = helpers(root, [
      failure === "mktemp" ? "mktemp() { return 1; }" : "mv() { return 1; }",
      'publish_pre_migrate_snapshots "$PWD/build/.vch-pre-migrate" backups 5 || echo kept',
      'cleanup_build_stage "$PWD/build"',
    ].join("\n"));
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("kept");
    expect(result.output).toContain("snapshot retained at");
    expect(result.output).toContain("Retained unpublished pre-migration snapshot");
    expect(await readFile(path.join(root, "build/.vch-pre-migrate", snapshot), "utf8")).toBe(snapshot);
  });
});
