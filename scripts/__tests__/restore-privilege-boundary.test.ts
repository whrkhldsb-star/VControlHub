// @vitest-environment node
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectArchive, INTEGRITY_MANIFEST } from "../lib/backup-archive.mjs";
import { parseEnvFile, restoreNodeInvocation } from "../lib/backup-common.mjs";
import { createBackupKeyCheck } from "../lib/backup-key.mjs";
import { resolveLocalTarBinary } from "../../src/lib/runtime/tar-binary";
const roots: string[] = [];
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "vch-r3b-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Round 3B restore privilege boundary", () => {
  it("validates both parts of a salted key check when inspecting a full archive", async () => {
    const dir = fixture();
    const check = createBackupKeyCheck("original");
    function inspect(encryptionKeyCheck: unknown) {
      writeFileSync(path.join(dir, INTEGRITY_MANIFEST), JSON.stringify({ version: 1, encryptionKeyCheck }));
      const tar = spawnSync(resolveLocalTarBinary(), ["-czf", "archive.tar.gz", INTEGRITY_MANIFEST], { cwd: dir });
      expect(tar.status).toBe(0);
      return inspectArchive(path.join(dir, "archive.tar.gz"));
    }
    await expect(inspect(check)).resolves.toMatchObject({ encryptionKeyCheck: check });
    await expect(inspect({ ...check, salt: "00" })).rejects.toThrow("ENCRYPTION_KEY");
    await expect(inspect({ ...check, digest: "x".repeat(64) })).rejects.toThrow("ENCRYPTION_KEY");
  });

  it("inspects and extracts a real archive using only the shipped restore scripts and Node built-ins", () => {
    const dir = fixture();
    cpSync("scripts/lib", path.join(dir, "lib"), { recursive: true });
    cpSync("scripts/restore.mjs", path.join(dir, "restore.mjs"));
    writeFileSync(path.join(dir, ".env.local"), "ENCRYPTION_KEY='target#key'\n");
    const tar = spawnSync(resolveLocalTarBinary(), ["-czf", "archive.tar.gz", ".env.local"], { cwd: dir });
    expect(tar.status).toBe(0);
    mkdirSync(path.join(dir, "output"));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { inspectArchive, extractRestoreFiles } from './lib/backup-archive.mjs';
      await extractRestoreFiles('archive.tar.gz', 'output', await inspectArchive('archive.tar.gz'));
      await import('./restore.mjs');
    `], { cwd: dir, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(path.join(dir, "output/.env.local"), "utf8")).toBe("ENCRYPTION_KEY='target#key'\n");
    const cli = spawnSync(process.execPath, ["restore.mjs"], { cwd: dir, encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(1);
    expect(cli.stderr).toContain("Usage: node scripts/restore.mjs");
    expect(parseEnvFile('export ENCRYPTION_KEY="first\nsecond" # comment\n').ENCRYPTION_KEY).toBe("first\nsecond");
    expect(parseEnvFile('ENCRYPTION_KEY="first\\"second"').ENCRYPTION_KEY).toBe('first\\"second');
  });

  it.each([[0, "svc-example", true], [0, "root", false], [1001, "svc-example", false], [undefined, "svc-example", false]] as const)("selects the correct Node child for UID %s and APP_USER %s", (uid, user, drop) => {
    for (const args of [["node_modules/prisma/build/index.js", "migrate", "deploy"], ["dist/seed.js"]]) {
      expect(restoreNodeInvocation(args, user, uid)).toEqual(drop
        ? ["/usr/sbin/runuser", ["-u", user, "--", process.execPath, ...args]] : [process.execPath, args]);
    }
  });

  it.each(["gnu", "pax"])("reads long %s member names produced by the platform tar", async (format) => {
    const { inspectArchive, extractRestoreFiles } = await import("../lib/backup-archive.mjs");
    const dir = fixture();
    const archive = path.join(dir, "long.tar.gz");
    const name = "storage/" + "a".repeat(110);
    mkdirSync(path.join(dir, "storage"));
    writeFileSync(path.join(dir, name), "fixture bytes");
    const tar = resolveLocalTarBinary();
    const bsd = spawnSync(tar, ["--version"], { encoding: "utf8" }).stdout?.includes("bsdtar");
    const created = spawnSync(tar, [`--format=${bsd && format === "gnu" ? "gnutar" : format}`, "-czf", "long.tar.gz", name], { cwd: dir, encoding: "utf8" });
    expect(created.status, created.stderr).toBe(0);
    const plan = await inspectArchive(archive);
    expect(plan.files.has(name)).toBe(true);
    await extractRestoreFiles(archive, path.join(dir, "out"), plan);
    expect(readFileSync(path.join(dir, "out", name), "utf8")).toBe("fixture bytes");
  });
});
