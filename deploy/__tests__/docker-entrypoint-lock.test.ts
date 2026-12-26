// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Normalize CRLF: Windows checkouts (core.autocrlf) keep the working copy in
// CRLF while the committed content (and Linux CI) is LF.
const entrypoint = readFileSync(path.resolve(process.cwd(), "docker-entrypoint.sh"), "utf8").replace(/\r\n/g, "\n");
const sh = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/sh.exe") : "sh";
// Windows runs the POSIX script through Git's sh when it is installed.
const withShell = process.platform !== "win32" || existsSync(sh) ? it : it.skip;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/**
 * Run the real entrypoint in a scratch image layout. The release migration
 * records its arguments and exits with MIGRATE_EXIT; the three services
 * record that they started and exit, which ends the container.
 */
async function start(env: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-entrypoint-"));
  roots.push(root);
  await mkdir(path.join(root, "scripts"));
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "scripts", "release-migrate.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("migrate.args", JSON.stringify(process.argv.slice(2)));
    process.exitCode = Number(process.env.MIGRATE_EXIT ?? 0);
  `);
  for (const name of ["server.js", "worker.js", "ssh-ws-proxy.js"]) {
    await writeFile(path.join(root, "dist", name), `require("node:fs").writeFileSync(${JSON.stringify(name + ".started")}, "");`);
  }
  const result = spawnSync(sh, [path.resolve("docker-entrypoint.sh")], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, RUN_MIGRATIONS_ON_START: "", SEED_ON_START: "", MIGRATE_EXIT: "0", ...env },
  });
  const args = existsSync(path.join(root, "migrate.args")) ? JSON.parse(await readFile(path.join(root, "migrate.args"), "utf8")) as string[] : null;
  return { result, args, started: existsSync(path.join(root, "server.js.started")) };
}

describe("docker-entrypoint.sh start-time release migration", () => {
  it("keeps the POSIX sh shebang and leaves locking, review and migration to the shared release migration", () => {
    expect(entrypoint.startsWith("#!/bin/sh\n")).toBe(true);
    expect(entrypoint).toContain('if ! node scripts/release-migrate.mjs "$@"; then');
    // One implementation of the lock, snapshot, migrate and seed steps: scripts/release-migrate.mjs.
    expect(entrypoint).not.toMatch(/pg_advisory_lock|prisma migrate deploy|dist\/seed\.js|pre_migrate_backup/);
  });

  withShell.each([
    [{}, ["--pre-migrate-backup", "--seed"]],
    [{ SEED_ON_START: "false" }, ["--pre-migrate-backup"]],
    [{ RUN_MIGRATIONS_ON_START: "false" }, ["--skip-migrate", "--seed"]],
  ])("maps %j to the release migration and starts the services after it", async (env, expected) => {
    const { result, args, started } = await start(env);
    expect(args).toEqual(expected);
    expect(started, result.stderr).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("refuses an interrupted file overlay before migrations or services start", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vch-compose-backups-"));
    roots.push(dir);
    await writeFile(path.join(dir, ".restore-files.jsonl"), "");
    const { result, args, started } = await start({ VCH_RESTORE_LOCK_DIR: dir });
    expect(result.status, result.stderr).toBe(75);
    expect(result.stderr).toContain("interrupted offline restore");
    expect(args).toBeNull();
    expect(started).toBe(false);
  });

  withShell("does not start a replica whose release migration failed", async () => {
    const { result, args, started } = await start({ MIGRATE_EXIT: "1" });
    expect(args).toEqual(["--pre-migrate-backup", "--seed"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("entrypoint: release migration failed; the container does not start");
    expect(started).toBe(false);
  });

  withShell("keeps RUN_MIGRATIONS_ON_START=false / SEED_ON_START=false clean for multi-replica deployments", async () => {
    // The whole block is skipped when both flags are off, so extra replicas
    // never touch the database at start.
    expect(entrypoint).toContain('if [ "${RUN_MIGRATIONS_ON_START:-true}" = "true" ] || [ "${SEED_ON_START:-true}" = "true" ]; then');
    expect(entrypoint).toContain("run_startup_migrations\nfi");
    expect(entrypoint).not.toContain("run_startup_migrations || true");
    const { args, started } = await start({ RUN_MIGRATIONS_ON_START: "false", SEED_ON_START: "false" });
    expect(args).toBeNull();
    expect(started).toBe(true);
  });
});
