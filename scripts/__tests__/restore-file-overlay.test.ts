// @vitest-environment node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyStagedFiles, recoverFileOverlays } from "../lib/restore-file-overlay.mjs";
import { resolveLocalTarBinary } from "../../src/lib/runtime/tar-binary";

let root: string;
let staging: string;
let app: string;
let target: string;
let journalDir: string;
const overlay = pathToFileURL(path.resolve("scripts/lib/restore-file-overlay.mjs")).href;
const contents = () => fs.readFile(target, "utf8");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "vch-file-overlay-"));
  app = path.join(root, "app");
  staging = path.join(root, "files");
  journalDir = path.join(root, "control");
  target = path.join(app, "storage", "photo.jpg");
  await fs.mkdir(journalDir);
  for (const dir of [app, staging]) await fs.mkdir(path.join(dir, "storage"), { recursive: true });
  await fs.writeFile(target, "original");
  await fs.writeFile(path.join(staging, "storage", "photo.jpg"), "restored");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// Exit the actual process at a filesystem boundary. No catch or finally in the runner gets a chance to execute.
function runWithFault(fault: string) {
  const code = [
    'import fs from "node:fs/promises";',
    'import { applyStagedFiles } from ' + JSON.stringify(overlay) + ';',
    'const [staging, app, journalDir, target] = process.argv.slice(1);',
    fault,
    'await applyStagedFiles(staging, app, journalDir);',
  ].join("\n");
  return spawnSync(process.execPath, ["--input-type=module", "-e", code, staging, app, journalDir, target], { encoding: "utf8" });
}

async function expectClean() {
  expect(await fs.readdir(journalDir)).toEqual([]);
  expect(await fs.readdir(path.dirname(target))).toEqual(["photo.jpg"]);
}

it("keeps the previous name visible if copying the replacement is interrupted", async () => {
  const child = runWithFault('fs.copyFile = async () => process.exit(71);');
  expect(child.status, child.stderr).toBe(71);
  expect(await contents()).toBe("original");
  await recoverFileOverlays(app, { journalDir });
  await expectClean();
});

const afterPublish = [
  'const rename = fs.rename;',
  'fs.rename = async (from, to) => { await rename(from, to); if (to === target) process.exit(72); };',
].join("\n");

function fileBackup(...flags: string[]) {
  const output = path.join(root, "archive.tar.gz");
  const result = spawnSync(process.execPath, ["scripts/backup.mjs", "--files", ...flags, output], {
    env: { ...process.env, APP_DIR: app, ENV_FILE: path.join(app, ".env.local"), BACKUP_DIR: root,
      FILE_VERSION_DIR: path.join(root, "history"), VCONTROLHUB_DEPLOY_MODE: "native" },
    encoding: "utf8",
  });
  return { ...result, output };
}

it.each([false, true])("refuses to archive an unfinished publication after its owner exits (safety snapshot: %s)", async (snapshot) => {
  journalDir = app;
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  const backup = snapshot ? fileBackup("--restore-snapshot") : fileBackup();
  expect(backup.status).toBe(1);
  expect(backup.stderr).toContain(".restore-files.jsonl");
  await expect(fs.stat(backup.output)).rejects.toMatchObject({ code: "ENOENT" });
  await recoverFileOverlays(app);
  expect(await contents()).toBe("original");
});

it("reverts a killed publication and can restore the same archive again", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  expect(await contents()).toBe("restored");
  await expect(recoverFileOverlays(app, {
    journalDir, verifyOffline: async () => { throw new Error("other clients"); },
  })).rejects.toThrow("other clients");
  expect(await contents()).toBe("restored");
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("original");
  await expectClean();
  await applyStagedFiles(staging, app, journalDir);
  expect(await contents()).toBe("restored");
  await expectClean();
});

it("keeps publications committed by an older runner with a final journal record", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  await fs.appendFile(path.join(journalDir, ".restore-files.jsonl"), '{"commit":true}\n');
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("restored");
  await expectClean();
});

it("recovers when links are unavailable and the interrupted commit left a partial journal line", async () => {
  const child = runWithFault('fs.link = async () => { throw Object.assign(Error("no links"), { code: "ENOTSUP" }); };\n' + afterPublish);
  expect(child.status, child.stderr).toBe(72);
  const [journal] = await fs.readdir(journalDir);
  await fs.appendFile(path.join(journalDir, journal!), '{"comm');
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("original");
  await expectClean();
});

it("replays split receipts for Unicode paths in reverse and drops only an unterminated tail", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  const file = path.join(journalDir, ".restore-files.jsonl");
  const [before, after] = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
  // An earlier runner may have included additional metadata on a publication record.
  const published = { ...JSON.parse(after!), details: "档案📂".repeat(64_000) };
  await fs.writeFile(file, before + "\n" + JSON.stringify(published) + '\n{"unfinished":');
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("original");
  await expectClean();
});

it("validates older receipts before rolling back a newer publication", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  const file = path.join(journalDir, ".restore-files.jsonl");
  const receipts = await fs.readFile(file, "utf8");
  await fs.writeFile(file, '{"token":"orphan","after":"missing"}\n' + receipts);
  await expect(recoverFileOverlays(app, { journalDir })).rejects.toThrow(/publication receipt/);
  expect(await contents()).toBe("restored");
  await fs.writeFile(file, receipts);
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("original");
  await expectClean();
});

it("refuses an unrelated installation and a replaced data directory on recovery", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  await expect(recoverFileOverlays(staging, { journalDir })).rejects.toThrow(/installation root/);
  const parent = path.dirname(target);
  const moved = path.join(root, "moved");
  await fs.rename(parent, moved);
  await fs.symlink(moved, parent, process.platform === "win32" ? "junction" : "dir");
  await expect(recoverFileOverlays(app, { journalDir })).rejects.toThrow(/directory changed/);
  expect(await contents()).toBe("restored");
});

it.skipIf(process.platform === "win32")("limits environment file permissions before publishing the staged copy", async () => {
  const env = path.join(app, ".env.local");
  await fs.writeFile(env, "old");
  await fs.chmod(env, 0o666);
  await fs.writeFile(path.join(staging, ".env.local"), "new");
  await applyStagedFiles(staging, app, journalDir);
  expect((await fs.stat(env)).mode & 0o777).toBe(0o640);
  expect(await fs.readFile(env, "utf8")).toBe("new");
  await expectClean();
});

it("retains both a post-crash edit and the rollback receipt for manual resolution", async () => {
  const child = runWithFault(afterPublish);
  expect(child.status, child.stderr).toBe(72);
  await fs.writeFile(target, "operator changed this after interruption");
  await expect(recoverFileOverlays(app, { journalDir })).rejects.toThrow(/changed/);
  expect(await contents()).toBe("operator changed this after interruption");
  expect(await fs.readdir(journalDir)).toHaveLength(1);
});

it("keeps a committed restore successful when old bytes cannot be cleaned up, then retries cleanup", async () => {
  journalDir = app;
  const child = runWithFault([
    'const unlink = fs.unlink;',
    'fs.unlink = async name => { if (name.includes(".vch-restore-") && name.endsWith(".old")) throw Error("busy"); return unlink(name); };',
  ].join("\n"));
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toContain("busy");
  expect(await contents()).toBe("restored");
  const notes = ".vch-restore-notes.old";
  await fs.writeFile(path.join(app, "storage", notes), "keep");
  const backup = fileBackup();
  expect(backup.status, backup.stderr).toBe(0);
  const listing = spawnSync(resolveLocalTarBinary(), ["-tzf", backup.output], { encoding: "utf8" });
  expect(listing.status, listing.stderr).toBe(0);
  expect(listing.stdout.trim().split(/\r?\n/).sort()).toEqual(["storage/", "storage/" + notes, "storage/photo.jpg"]);
  await recoverFileOverlays(app, { journalDir });
  expect(await contents()).toBe("restored");
  expect(await fs.readdir(app)).toEqual(["storage"]);
  expect((await fs.readdir(path.dirname(target))).sort()).toEqual([notes, "photo.jpg"]);
});

it("reverts files and new directories across roots if a later overlay cannot be applied", async () => {
  const history = path.join(root, "history");
  await fs.writeFile(path.join(app, ".env.local"), "FILE_VERSION_DIR=../history\n");
  await fs.mkdir(path.join(history, "blob"), { recursive: true });
  const versions = staging + "-file-versions";
  await fs.mkdir(versions);
  await fs.writeFile(path.join(versions, "blob"), "not a directory");
  await fs.mkdir(path.join(staging, "uploads"));
  await fs.writeFile(path.join(staging, "uploads", "new"), "new");
  await expect(applyStagedFiles(staging, app, journalDir)).rejects.toThrow(/non-regular/);
  expect(await contents()).toBe("original");
  expect(await fs.readdir(app)).toEqual([".env.local", "storage"]);
  await expectClean();
});
