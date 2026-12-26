// @vitest-environment node
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, chown, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installFakeRestoreTools } from "./helpers/fake-restore-tools";

const runFile = promisify(execFile);
const runner = path.resolve("scripts/backup.mjs");
const common = path.resolve("scripts/lib/backup-common.mjs");
function storageDump(rows = "", versions = "") {
  return [
    'COPY public."StorageNode" (id, driver, "basePath") FROM stdin;',
    "local\tLOCAL\tstorage", "\\.",
    'COPY public.file_entries ("storageNodeId", "relativePath", "entryType", "isDeleted", "deleteBatchId", size, "checksumSha256") FROM stdin;',
    ...(rows ? [rows] : []), "\\.",
    'COPY public.file_versions ("blobRelativePath", "sizeBytes", "checksumSha256") FROM stdin;',
    ...(versions ? [versions] : []), "\\.", "-- PostgreSQL database dump complete", "",
  ].join("\n");
}

it.each(["--database", "--full"])("refuses a %s snapshot that would need both installation keys", async mode => {
  const app = await mkdtemp(path.join(os.tmpdir(), "backup-rotation-"));
  try {
    const file = path.join(app, ".env.local");
    await writeFile(file, mode === "--database" ? "ENCRYPTION_KEY_PREVIOUS=older-key\n" : "");
    const env = { ...process.env, APP_DIR: app, ENV_FILE: file, BACKUP_DIR: app,
      ENCRYPTION_KEY: "newer-key", ENCRYPTION_KEY_PREVIOUS: mode === "--full" ? "older-key" : "" };
    const error = await runFile(process.execPath, [runner, mode], { env }).then(() => "", e => String(e.stderr));
    expect(error).toContain("Finish encryption key rotation");
    expect(error).not.toMatch(/older-key|newer-key/);
    expect(await readdir(app)).toEqual([".env.local"]);
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("backup runner recovery guarantees", () => {
  let tmp: string;
  let app: string;
  let backups: string;
  let bin: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "vch-backup-runner-"));
    app = path.join(tmp, "app");
    backups = path.join(tmp, "backups");
    bin = path.join(tmp, "bin");
    await mkdir(path.join(app, "storage"), { recursive: true });
    await mkdir(backups);
    await mkdir(bin);
    await writeFile(path.join(app, "storage", "local.txt"), "local fixture");
    await writeFile(path.join(app, ".env.local"), "DATABASE_URL=postgresql://test:secret%21@127.0.0.1/fixture\n");
    env = { ...process.env, APP_DIR: app, ENV_FILE: path.join(app, ".env.local"), APP_NAME: "fixture", BACKUP_DIR: backups, BACKUP_RETENTION_DAYS: "30", PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    delete env.DATABASE_URL;
    delete env.BACKUP_EXTRA_PATHS_JSON;
    // Never this host's real history directory.
    env.FILE_VERSION_DIR = path.join(tmp, "no-file-versions");
    delete env.BACKUP_INCLUDE_ENV;
    delete env.BACKUP_MAX_BYTES;
    await fakeDump(`process.stdout.write(${JSON.stringify(storageDump())});`);
  });

  afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

  async function fakeDump(code: string) {
    const file = path.join(bin, "pg_dump");
    await writeFile(file, `#!${process.execPath}\n${code}\n`);
    await chmod(file, 0o755);
  }

  it("does not publish a dump if a rotation started and finished while pg_dump ran", async () => {
    await fakeDump(`require("node:fs").appendFileSync(process.env.ENV_FILE, "ENCRYPTION_KEY=new-key\\n");
process.stdout.write(${JSON.stringify(storageDump())});`);
    await expect(runFile(process.execPath, [runner], { env }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("Finish encryption key rotation") });
    expect(await readdir(backups)).toEqual([]);
  });

  it("keeps a file backup when tar only warns that a file changed while it was read, and fails on a real error", async () => {
    // Anything written under storage/, downloads/ or logs/ during the minutes a backup takes (a download, an upload,
    // a VPS backup) made GNU tar exit 1, and the whole backup failed with no archive published.
    async function fakeTar(createExit: number) {
      const file = path.join(bin, "tar");
      await writeFile(file, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const real = ["/usr/bin/tar", "/bin/tar"].find((candidate) => require("node:fs").existsSync(candidate));
const result = spawnSync(real, args, { stdio: ["ignore", "inherit", "inherit"] });
if (args.includes("-czf") && result.status === 0) { process.stderr.write("tar: storage/big.bin: file changed as we read it\\n"); process.exit(${createExit}); }
process.exit(result.status ?? 2);
`);
      await chmod(file, 0o755);
    }
    const output = path.join(backups, "files.tar.gz");
    await fakeTar(1);
    const withFakeTar = { ...env, TAR_BIN: path.join(bin, "tar") };
    await runFile(process.execPath, [runner, "--files", output], { env: withFakeTar });
    expect((await runFile("tar", ["-tzf", output])).stdout).toContain("storage/local.txt");

    const fullOutput = path.join(backups, "full.tar.gz");
    await expect(runFile(process.execPath, [runner, "--full", fullOutput], { env: withFakeTar }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("exited with code 1") });
    await expect(stat(fullOutput)).rejects.toMatchObject({ code: "ENOENT" });

    // Some tar builds leave the exit code at zero for a vanished member.
    await fakeTar(0);
    await expect(runFile(process.execPath, [runner, "--full", fullOutput], { env: withFakeTar }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("tar reported a packing warning") });
    await expect(stat(fullOutput)).rejects.toMatchObject({ code: "ENOENT" });

    await rm(output, { force: true });
    await fakeTar(2);
    await expect(runFile(process.execPath, [runner, "--files", output], { env: withFakeTar })).rejects.toMatchObject({ stderr: expect.stringContaining("exited with code 2") });
    await expect(stat(output)).rejects.toThrow();
  });

  it("archives configured external data and recovery keys with a restrictive mode", async () => {
    const external = path.join(tmp, "external");
    await mkdir(external);
    await writeFile(path.join(external, "real.txt"), "external fixture");
    const output = path.join(backups, "full.tar.gz");
    await runFile(process.execPath, [runner, "--full", output], { env: { ...env, BACKUP_EXTRA_PATHS_JSON: JSON.stringify([external]), BACKUP_INCLUDE_ENV: "true" } });
    const members = (await runFile("tar", ["-tzf", output])).stdout;
    expect(members).toContain("storage/local.txt");
    expect(members).toContain(".env.local");
    const manifest = JSON.parse((await runFile("tar", ["-xOzf", output, "external-data.json"])).stdout);
    expect((await runFile("tar", ["-xOzf", output, `${manifest.paths[0].member}/real.txt`])).stdout).toBe("external fixture");
    const { stdout: sql } = await runFile("tar", ["-xOzf", output, "database.sql.gz"], { encoding: "buffer" });
    expect(gunzipSync(sql).toString()).toBe(storageDump());
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  it.each(["node", "database wrapper", "full wrapper"])("%s never publishes a dump whose process fails after writing stdout", async (entrypoint) => {
    await fakeDump("process.stdout.write('partial SQL'); setTimeout(() => process.exit(7), 30);");
    const output = path.join(backups, "failed.sql.gz");
    const file = entrypoint === "node" ? process.execPath : "bash";
    const args = entrypoint === "node" ? [runner, output] : entrypoint === "database wrapper"
      ? [path.resolve("scripts/backup-db.sh"), output] : [path.resolve("deploy/backup.sh"), "--full", output];
    await expect(runFile(file, args, { env })).rejects.toThrow();
    expect(await readdir(backups)).toEqual([]);
  });

  it.each(["node", "full wrapper"])("%s preserves an existing archive and removes temporary artifacts", async (entrypoint) => {
    const output = path.join(backups, "existing.tar.gz");
    await writeFile(output, "keep existing backup");
    await expect(runFile(entrypoint === "node" ? process.execPath : "bash", [entrypoint === "node" ? runner : path.resolve("deploy/backup.sh"), "--full", output], { env })).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe("keep existing backup");
    expect(await readdir(backups)).toEqual(["existing.tar.gz"]);
  });

  it("keeps the file history bodies the database dump refers to", async () => {
    // The dump held the FileVersion rows; the bodies, outside the app
    // directory, were left out of the archive.
    const versions = path.join(tmp, "history");
    await mkdir(path.join(versions, "node_1"), { recursive: true });
    await writeFile(path.join(versions, "node_1", "v1.blob"), "old body");
    const customer = path.join(tmp, "customer-storage");
    await mkdir(customer);
    await writeFile(path.join(customer, "report.txt"), "current body");
    const output = path.join(backups, "full-history.tar.gz");
    await runFile(process.execPath, [runner, "--full", output], { env: { ...env, FILE_VERSION_DIR: versions, STORAGE_ROOT: customer } });
    const storageManifest = JSON.parse((await runFile("tar", ["-xOzf", output, "external-data.json"])).stdout);
    expect((await runFile("tar", ["-xOzf", output, `${storageManifest.paths[0].member}/report.txt`])).stdout).toBe("current body");
    const manifest = JSON.parse((await runFile("tar", ["-xOzf", output, "file-versions.json"])).stdout);
    expect((await runFile("tar", ["-xOzf", output, `${manifest.member}/node_1/v1.blob`])).stdout).toBe("old body");

    // Inside the app directory (the Docker layout) it is an ordinary member.
    const inside = path.join(app, "file-versions");
    await mkdir(inside);
    await writeFile(path.join(inside, "v2.blob"), "kept");
    const second = path.join(backups, "full-inside.tar.gz");
    await runFile(process.execPath, [runner, "--full", second], { env: { ...env, FILE_VERSION_DIR: inside } });
    expect((await runFile("tar", ["-xOzf", second, "file-versions/v2.blob"])).stdout).toBe("kept");
  });

  it("checks the archived bodies against the embedded dump before publishing", async () => {
    const output = path.join(backups, "checked.tar.gz");
    const hash = createHash("sha256").update("local fixture").digest("hex");
    const row = (file: string, checksum = hash) => `local\t${file}\tFILE\tf\t\\N\t13\t${checksum}`;
    for (const [rows, versions, error] of [
      [row("lost.txt"), "", "missing 1 referenced file"],
      [row("recycled.txt").replace("f\t\\N", "t\tbatch"), "", "missing 1 referenced file"],
      [row("local.txt", "0".repeat(64)), "", "checksum mismatch"],
      [row("local.txt"), "v1.blob\t13\t" + hash, "outside archive coverage"],
    ] as const) {
      await fakeDump(`process.stdout.write(${JSON.stringify(storageDump(rows, versions))});`);
      await expect(runFile(process.execPath, [runner, "--full", output], { env }))
        .rejects.toMatchObject({ stderr: expect.stringContaining(error) });
      expect(await readdir(backups)).toEqual([]);
    }
    await fakeDump(`process.stdout.write(${JSON.stringify(storageDump(row("local.txt")))});`);
    const result = await runFile(process.execPath, [runner, "--full", output], { env });
    expect(result.stdout).toContain("Verified archive integrity against 1 database file reference");
    expect(JSON.parse((await runFile("tar", ["-xOzf", output, "backup-integrity.json"])).stdout)).toMatchObject({
      databaseFileReferences: "verified", tarWarningsAllowed: false,
    });
  });

  it("takes a files-only restore snapshot of the installation environment and configured version store", async () => {
    const versions = path.join(tmp, "target-history");
    await mkdir(versions);
    await writeFile(path.join(versions, "before.blob"), "original");
    await writeFile(path.join(app, ".env.runtime"), "ENCRYPTION_KEY=original-key");
    const output = path.join(backups, "safety.tar.gz");
    await runFile(process.execPath, [runner, "--files", "--restore-snapshot", output], {
      env: { ...env, FILE_VERSION_DIR: versions, BACKUP_INCLUDE_ENV: "false" },
    });
    const manifest = JSON.parse((await runFile("tar", ["-xOzf", output, "file-versions.json"])).stdout);
    expect((await runFile("tar", ["-xOzf", output, `${manifest.member}/before.blob`])).stdout).toBe("original");
    expect((await runFile("tar", ["-xOzf", output, ".env.runtime"])).stdout).toBe("ENCRYPTION_KEY=original-key");
    expect((await runFile("tar", ["-tzf", output])).stdout).not.toContain("database.sql.gz");
  });

  it("stores hard-linked files as files, so the backup restores", async () => {
    // Two names for one file in storage: GNU tar stored the second as a hard
    // link, and the backup's own restore refused the archive.
    const { link } = await import("node:fs/promises");
    await writeFile(path.join(app, "storage", "report.txt"), "same body");
    await link(path.join(app, "storage", "report.txt"), path.join(app, "storage", "report-copy.txt"));
    const archive = path.join(backups, "files-links.tar.gz");
    await runFile(process.execPath, [runner, "--files", archive], { env });

    const target = path.join(tmp, "target");
    await mkdir(target);
    await writeFile(path.join(target, ".env.local"), "DATABASE_URL=postgresql://tester@127.0.0.1/audit_target\n");
    const restoreBin = await installFakeRestoreTools(tmp);
    await runFile(process.execPath, ["scripts/restore.mjs", "files", archive, target], {
      cwd: process.cwd(),
      env: { ...env, PATH: `${restoreBin}${path.delimiter}${env.PATH}`, APP_DIR: target, ENV_FILE: path.join(target, ".env.local"), CONFIRM_RESTORE: "1", DEPLOY_LOCK: path.join(tmp, "no-deploy.lock") },
    });
    await expect(readFile(path.join(target, "storage", "report.txt"), "utf8")).resolves.toBe("same body");
    await expect(readFile(path.join(target, "storage", "report-copy.txt"), "utf8")).resolves.toBe("same body");
  });

  it("fails, rather than publishing an archive the restore would refuse, on a special file", async () => {
    await runFile("mkfifo", [path.join(app, "storage", "pipe")]);
    const archive = path.join(backups, "files-fifo.tar.gz");
    await expect(runFile(process.execPath, [runner, "--files", archive], { env })).rejects.toMatchObject({ stderr: expect.stringMatching(/special files are not supported: storage\/pipe/) });
    expect((await readdir(backups)).filter((name) => name.startsWith("files-fifo"))).toEqual([]);
  });

  it("keeps the previous backup, and names the statement, when the restore would refuse the new dump", async () => {
    // Such a dump was published as a good backup, and the run aged out an older one the restore takes.
    const previous = path.join(backups, "fixture_20260101_000000.sql.gz");
    await writeFile(previous, gzipSync(storageDump()));
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await utimes(previous, old, old);
    await fakeDump(`process.stdout.write(${JSON.stringify(`CREATE VIEW public.report AS\n SELECT 1 AS id;\n${storageDump()}`)});`);
    await expect(runFile(process.execPath, [runner], { env })).rejects.toMatchObject({ stderr: expect.stringContaining("CREATE VIEW public.report AS SELECT 1 AS id;") });
    expect(await readdir(backups)).toEqual(["fixture_20260101_000000.sql.gz"]);
  });

  it.skipIf(typeof process.getuid !== "function" || process.getuid() !== 0)("gives files restored by root to the owner of the installation, so the service can write them", async () => {
    // The documented offline restore runs as root; its files stayed root's and uploads then failed with EACCES.
    const archive = path.join(backups, "files-owner.tar.gz");
    await runFile(process.execPath, [runner, "--files", archive], { env });

    const target = path.join(tmp, "owned-target");
    await mkdir(target);
    await writeFile(path.join(target, ".env.local"), "DATABASE_URL=postgresql://tester@127.0.0.1/audit_target\n");
    await chown(target, 23456, 23456);
    const restoreBin = await installFakeRestoreTools(tmp);
    await runFile(process.execPath, ["scripts/restore.mjs", "files", archive, target], {
      cwd: process.cwd(),
      env: { ...env, PATH: `${restoreBin}${path.delimiter}${env.PATH}`, APP_DIR: target, ENV_FILE: path.join(target, ".env.local"), CONFIRM_RESTORE: "1", DEPLOY_LOCK: path.join(tmp, "no-deploy.lock") },
    });

    const restored = await stat(path.join(target, "storage", "local.txt"));
    expect([restored.uid, restored.gid]).toEqual([23456, 23456]);
    expect((await stat(path.join(target, "storage"))).uid).toBe(23456);
  });

  it("restores history kept inside the app directory into the target's own history directory", async () => {
    // Backed up from <app>/file-versions (the Docker layout), restored to an
    // instance whose FILE_VERSION_DIR is elsewhere: the bodies used to land
    // in <target>/file-versions, and the configured directory stayed empty.
    const inside = path.join(app, "file-versions");
    await mkdir(path.join(inside, "node_1"), { recursive: true });
    await writeFile(path.join(inside, "node_1", "v1.blob"), "body");
    const archive = path.join(backups, "full-inside.tar.gz");
    await runFile(process.execPath, [runner, "--full", archive], { env: { ...env, FILE_VERSION_DIR: inside } });

    const target = path.join(tmp, "target");
    const history = path.join(tmp, "target-history");
    await mkdir(target);
    await writeFile(path.join(target, ".env.local"), "DATABASE_URL=postgresql://tester@127.0.0.1/audit_target\n");
    const restoreBin = await installFakeRestoreTools(tmp);
    await runFile(process.execPath, ["scripts/restore.mjs", "files", archive, target], {
      cwd: process.cwd(),
      env: { ...env, PATH: `${restoreBin}${path.delimiter}${env.PATH}`, APP_DIR: target, ENV_FILE: path.join(target, ".env.local"), FILE_VERSION_DIR: history, CONFIRM_RESTORE: "1", DEPLOY_LOCK: path.join(tmp, "no-deploy.lock") },
    });

    await expect(readFile(path.join(history, "node_1", "v1.blob"), "utf8")).resolves.toBe("body");
    await expect(readFile(path.join(target, "file-versions", "node_1", "v1.blob"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(target, "storage", "local.txt"), "utf8")).resolves.toBe("local fixture");
  });

  it("prunes expired managed full/files/db backups while preserving unrelated files and symlinks", async () => {
    const expired = ["fixture_full_20000101_000000.tar.gz", "fixture_files_20000101_000000.tar.gz", "fixture_20000101_000000.sql.gz"];
    const old = new Date("2000-01-01");
    for (const name of [...expired, "pre-upgrade.sql.gz", "another_full_20000101_000000.tar.gz"]) {
      const file = path.join(backups, name);
      await writeFile(file, "old"); await utimes(file, old, old);
    }
    await symlink(path.join(backups, "pre-upgrade.sql.gz"), path.join(backups, "fixture_full_20000102_000000.tar.gz"));
    await runFile(process.execPath, [runner, "--full"], { env });
    const remaining = await readdir(backups);
    for (const name of expired) expect(remaining).not.toContain(name);
    expect(remaining).toContain("pre-upgrade.sql.gz");
    expect(remaining).toContain("another_full_20000101_000000.tar.gz");
    expect(remaining).toContain("fixture_full_20000102_000000.tar.gz");
  });

  it("rejects an external directory containing the backup output", async () => {
    await expect(runFile(process.execPath, [runner, "--full"], { env: { ...env, BACKUP_EXTRA_PATHS_JSON: JSON.stringify([tmp]) } })).rejects.toMatchObject({ stderr: expect.stringContaining("External backup path overlaps") });
    expect(await readdir(backups)).toEqual([]);
  });

  it("caps managed archive size while keeping the fresh backup and pre-upgrade snapshots", async () => {
    for (const name of ["fixture_full_20260901_000000.tar.gz", "fixture_full_20260902_000000.tar.gz", "pre-upgrade.tar.gz"]) {
      await writeFile(path.join(backups, name), Buffer.alloc(4096));
    }
    await runFile(process.execPath, [runner, "--full"], { env: { ...env, BACKUP_MAX_BYTES: "1024" } });
    const remaining = await readdir(backups);
    expect(remaining).toContain("pre-upgrade.tar.gz");
    expect(remaining.filter((name) => /^fixture_full_\d{8}_\d{6}\.tar\.gz$/.test(name))).toHaveLength(1);
    expect(remaining).not.toContain("fixture_full_20260901_000000.tar.gz");
    expect(remaining).not.toContain("fixture_full_20260902_000000.tar.gz");
  });

});

it("passes PostgreSQL credentials through the environment instead of argv on every platform", async () => {
  const program = `import {pgConnection} from ${JSON.stringify(pathToFileURL(common).href)}; const c=pgConnection({DATABASE_URL:'postgresql://test:secret%21@localhost/db'}); console.log(JSON.stringify(c));`;
  const result = JSON.parse((await runFile(process.execPath, ["--input-type=module", "-e", program])).stdout);
  expect(result.connArgs.join(" ")).not.toContain("secret");
  expect(result.childEnv.PGPASSWORD).toBe("secret!");
});

it("hands pg_dump and psql only parameters libpq knows, dropping the pool settings the application reads", async () => {
  // libpq refuses unknown URI parameters ("invalid URI query parameter"), so every backup and restore failed for a
  // DATABASE_URL carrying pool_max / connection_limit / pool_idle_timeout / schema.
  const url = "postgresql://test:secret@db.example/app?sslmode=require&pool_max=5&connection_limit=10&pool_idle_timeout=30&schema=public&application_name=vch&pgbouncer=true";
  const program = `import {pgConnection} from ${JSON.stringify(pathToFileURL(common).href)}; console.log(JSON.stringify(pgConnection({DATABASE_URL:${JSON.stringify(url)}})));`;
  const result = JSON.parse((await runFile(process.execPath, ["--input-type=module", "-e", program])).stdout);
  const connection = new URL(result.connArgs[0]);
  expect([...connection.searchParams.keys()].sort()).toEqual(["application_name", "sslmode"]);
  expect(connection.searchParams.get("sslmode")).toBe("require");
  expect(result.childEnv.PGPASSWORD).toBe("secret");
});

it.skipIf(process.platform !== "win32")("matches a Windows history root to the native path tar was given", async () => {
  const { expectedArchiveFiles } = await import("../lib/backup-file-integrity.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "vch-history-path-"));
  try {
    const dump = path.join(dir, "db.sql.gz");
    const history = path.join(dir, "history");
    await mkdir(history);
    await writeFile(dump, gzipSync(storageDump("", "v1.blob\t13\t\\N")));
    const { expected } = await expectedArchiveFiles(
      dump, {}, dir, [{ directory: await realpath(history), member: "file-versions" }],
      path.toNamespacedPath(history), (value: string) => path.resolve(dir, value),
    );
    expect([...expected.keys()]).toEqual(["file-versions/v1.blob"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps a split schema marker intact and passes a literal pg_dump pattern through native Windows argv", async () => {
  const { pgDumpSchemaArgs } = await import("../lib/backup-common.mjs");
  const { checkRestoreSchema } = await import("../lib/dump-filter.mjs");
  const schema = 'Mixed "Tenant" *';
  const first = Buffer.from("-- VControlHub application schema " + Buffer.from(schema).toString("hex") + "\r\n");
  const dump = Buffer.concat([first, Buffer.alloc(300, 32)]);
  for (const offset of [...Array.from({ length: first.length }, (_, i) => i + 1), 255, 256, 257]) {
    const chunks = [dump.subarray(0, offset), dump.subarray(offset)];
    expect(Buffer.concat(await Array.fromAsync(checkRestoreSchema(chunks, schema)))).toEqual(dump);
    await expect(Array.fromAsync(checkRestoreSchema(chunks, "public"))).rejects.toThrow("schemas differ");
  }
  await expect(Array.fromAsync(checkRestoreSchema([first.subarray(0, -2)], "public"))).rejects.toThrow("schemas differ");
  const args = pgDumpSchemaArgs(schema);
  const { stdout } = await runFile(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...args]);
  expect(JSON.parse(stdout)).toEqual(["--schema", '"Mixed ""Tenant"" *"']);
});

it("skips sync, legacy, retired-root, and absent tombstones while still verifying live manual recycles", async () => {
  const { expectedArchiveFiles } = await import("../lib/backup-file-integrity.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "vch-backup-integrity-"));
  try {
    const appDir = path.join(dir, "app");
    const storageDir = path.join(appDir, "storage");
    const dumpPath = path.join(dir, "database.sql.gz");
    const sql = [
      'COPY public."StorageNode" (id, driver, "basePath") FROM stdin;',
      "local\tLOCAL\tstorage",
      "\\.",
      'COPY public.file_entries ("storageNodeId", "relativePath", "entryType", "isDeleted", "deleteBatchId", size, "checksumSha256", "deletedAgentRoot", "storageVersion") FROM stdin;',
      "local\tactive.txt\tFILE\tf\t\\N\t12\t\\N\t\\N\t\\N",
      "local\tmanual-recycled.txt\tFILE\tt\tbatch-manual\t15\t\\N\tdev:1:ino:2\t1:2:15:100",
      "local\tsync-tombstone.txt\tFILE\tt\tbatch-sync\t20\t\\N\t\\N\t\\N",
      "local\tlegacy-tombstone.txt\tFILE\tt\tlegacy-abc\t30\t\\N\t\\N\t\\N",
      "local\tretired-root.txt\tFILE\tt\tbatch-old\t40\t\\N\tretired-root\t1:2:40:100",
      "local\trecycled-absent.txt\tFILE\tt\tbatch-absent\t50\t\\N\tdev:1:ino:2\tabsent",
      "\\.",
      'COPY public.file_versions ("blobRelativePath", "sizeBytes", "checksumSha256") FROM stdin;',
      "\\.",
      "-- PostgreSQL database dump complete",
      "",
    ].join("\n");
    await writeFile(dumpPath, gzipSync(Buffer.from(sql, "utf8")));
    const { expected } = await expectedArchiveFiles(
      dumpPath,
      {},
      appDir,
      [{ member: "storage", directory: storageDir }],
      path.join(dir, "versions"),
      (value: string) => path.resolve(appDir, value),
    );
    expect([...expected.keys()].sort()).toEqual([
      "storage/active.txt",
      "storage/manual-recycled.txt",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
