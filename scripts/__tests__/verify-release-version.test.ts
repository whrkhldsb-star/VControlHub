// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const old = "20261225160000_prior_release";
const approval = "20261228025700_api_token_command_approval";
const transfer = "20261231131000_share_transfer_bytes";
const table = (names: string[]) => names.map(name => `| \`${name}\` | Change |`).join("\r\n");

describe("the release migration inventory", () => {
  let root: string;

  async function addMigration(name: string) {
    const directory = path.join(root, "prisma/migrations", name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "migration.sql"), "SELECT 1;");
  }

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vch-release-migrations-"));
    await mkdir(path.join(root, "deploy"));
    await mkdir(path.join(root, "scripts"));
    for (const file of ["verify-release-version.mjs", "release-notes.mjs"]) {
      await copyFile(path.resolve("scripts", file), path.join(root, "scripts", file));
    }
    const version = "0.4.0";
    await writeFile(path.join(root, "package.json"), JSON.stringify({ version }));
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ version, packages: { "": { version } } }));
    await addMigration(old);
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args]);
    git("init", "-q");
    git("add", "prisma");
    git("commit", "-qm", "prior release");
    git("tag", "-a", "v0.3.0", "-m", "prior release");
  });

  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

  async function check(english: string[], chinese: string[]) {
    await writeFile(path.join(root, "CHANGELOG.md"), [
      "## [0.4.0] - 2026-12-31", "Changes", table(english),
      "## [0.4.0-rc.1] - 2026-12-30", table([approval]),
      "## [0.3.0] - 2026-12-25", table([old]),
    ].join("\r\n"));
    await writeFile(path.join(root, "deploy/README.md"), [
      "### 从 0.3.0 升级到 0.4.0", table(chinese), "### 历史记录", table([old, approval]),
    ].join("\r\n"));
    return spawnSync(process.execPath, ["scripts/verify-release-version.mjs", "v0.4.0", "--check-migrations"], { cwd: root, encoding: "utf8" });
  }

  it("compares both current sections with the previous stable tag, including an omitted intervening migration", async () => {
    const unchanged = await check([], []);
    expect(unchanged.status, unchanged.stderr).toBe(0);
    await addMigration(approval);
    await addMigration(transfer);
    const all = [approval, transfer];
    const complete = await check(all, all);
    expect(complete.status, complete.stderr).toBe(0);
    expect(complete.stdout).toContain("from=v0.3.0 to=v0.4.0 count=2");

    for (const [file, english, chinese, wrong] of [
      ["CHANGELOG.md", [transfer], all, approval],
      ["deploy/README.md", all, [transfer], approval],
      ["deploy/README.md", all, [...all, old], old],
      ["CHANGELOG.md", [...all, transfer], all, transfer],
    ] as const) {
      const rejected = await check([...english], [...chinese]);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain(file);
      expect(rejected.stderr).toContain(wrong);
    }
  });
});
