// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

/** Releases under the names an upgrade archives them by, replaced on the first, second, … of December. */
async function archives(names: string[]) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-archives-"));
  roots.push(root);
  for (const [index, name] of names.entries()) {
    const dir = path.join(root, "dist.releases", name);
    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await writeFile(path.join(dir, "node_modules", "program.js"), name);
    const replaced = new Date(Date.UTC(2026, 11, index + 1));
    await utimes(dir, replaced, replaced);
  }
  return root;
}

function prune(root: string, keep: string) {
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'log() { echo "log $*"; }', 'warn() { echo "warn $*"; }',
    `source "${path.resolve("deploy/package.sh").replaceAll("\\", "/")}"`,
    `prune_archived_releases "$PWD/dist.releases" "${keep}"`,
  ].join("\n")], { cwd: root, encoding: "utf8", timeout: 30_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return readdir(path.join(root, "dist.releases")).then((left) => left.sort());
}

describe("the programs upgrades have replaced", () => {
  it("keeps the newest by the time they were replaced, not by their random names", async () => {
    const root = await archives([".vch-upgrade.zzzzzzz1", ".vch-upgrade.mmmmmmm2", ".vch-upgrade.yyyyyyy3", ".vch-upgrade.bbbbbbb4", ".vch-upgrade.aaaaaaa5"]);
    expect(await prune(root, "3")).toEqual([".vch-upgrade.aaaaaaa5", ".vch-upgrade.bbbbbbb4", ".vch-upgrade.yyyyyyy3"]);
    expect(await prune(root, "3")).toHaveLength(3);
  });

  it("takes what is not a number for the default of three, and never removes the last one", async () => {
    const root = await archives([".vch-upgrade.aaaaaaa1", ".vch-upgrade.aaaaaaa2", ".vch-upgrade.aaaaaaa3", ".vch-upgrade.aaaaaaa4"]);
    expect(await prune(root, "many")).toEqual([".vch-upgrade.aaaaaaa2", ".vch-upgrade.aaaaaaa3", ".vch-upgrade.aaaaaaa4"]);
    expect(await prune(root, "0")).toEqual([".vch-upgrade.aaaaaaa4"]);
  });

  it("leaves everything alone that no upgrade put there", async () => {
    const root = await archives(["before the move", ".vch-upgrade.aaaaaaa1", ".vch-upgrade.aaaaaaa2"]);
    await writeFile(path.join(root, "dist.releases", ".vch-upgrade.textfile"), "");
    await mkdir(path.join(root, "elsewhere"));
    await writeFile(path.join(root, "elsewhere", "data"), "kept");
    // Windows gives an ordinary account no symbolic links, but a junction, which this shell also takes for one.
    await symlink(path.join(root, "elsewhere"), path.join(root, "dist.releases", ".vch-upgrade.linklink"), "junction");
    expect(await prune(root, "1")).toEqual([".vch-upgrade.aaaaaaa2", ".vch-upgrade.linklink", ".vch-upgrade.textfile", "before the move"]);
    expect(await readFile(path.join(root, "elsewhere", "data"), "utf8")).toBe("kept");
  });

  it("are thinned out once the new release runs, just before the upgrade says it is done", async () => {
    const upgrade = (await readFile(path.resolve("deploy/upgrade.sh"), "utf8")).replaceAll("\r\n", "\n");
    expect(upgrade).toContain([
      '  mv -T -- "${old}" "${archive}"',
      // The unit files the new release replaced go with the program they belonged to before any is removed.
      '  complete_units "${archive}"',
      '  prune_archived_releases "${APP_DIR}/dist.releases" "${UPGRADE_RELEASES_KEEP:-3}"',
      '  log "Upgrade completed.',
    ].join("\n"));
  });
});
