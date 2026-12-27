import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const refused = vi.hoisted(() => ({ directories: new Set<string>() }));
// Windows grants "write" on every directory, and a test that runs as root is refused nothing.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    access: async (target: string, mode?: number) => {
      await original.access(target);
      if (mode && refused.directories.has(target)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    },
  };
});
vi.mock("@/lib/image-bed/constants", () => ({ get UPLOAD_DIR() { return path.join(root, "images"); } }));

const { unwritableDataDirectories } = await import("../data-directories");

let root = "";
const at = (...parts: string[]) => path.join(root, ...parts);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vch-data-directories-"));
  await Promise.all(["backups", "images", "file-versions/node-a", "file-versions/node-b"].map((name) => mkdir(at(name), { recursive: true })));
  vi.stubEnv("BACKUP_DIR", at("backups"));
  vi.stubEnv("FILE_VERSION_DIR", at("file-versions"));
  refused.directories.clear();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("finds nothing where the service can write everywhere", async () => {
  expect(await unwritableDataDirectories(root)).toEqual([]);
});

it("refuses a writable executable file in place of a data directory or its parent", async () => {
  const file = at("not a directory");
  await writeFile(file, "", { mode: 0o777 });
  vi.stubEnv("BACKUP_DIR", file);
  expect(await unwritableDataDirectories(root)).toEqual([file]);
  vi.stubEnv("BACKUP_DIR", path.join(file, "new"));
  expect(await unwritableDataDirectories(root)).toEqual([path.join(file, "new")]);
});

it("names a directory another account owns once, not each folder in it", async () => {
  for (const directory of [at("file-versions"), at("file-versions", "node-a"), at("images")]) refused.directories.add(directory);
  expect(await unwritableDataDirectories(root)).toEqual([at("images"), at("file-versions")]);
});

it("names the folder of the one storage node whose history cannot be kept", async () => {
  refused.directories.add(at("file-versions", "node-b"));
  expect(await unwritableDataDirectories(root)).toEqual([at("file-versions", "node-b")]);
});

it("asks the parent about a directory that is made on first use", async () => {
  await rm(at("backups"), { recursive: true });
  expect(await unwritableDataDirectories(root)).toEqual([]);
  refused.directories.add(root);
  expect(await unwritableDataDirectories(root)).toEqual([at("backups")]);
});
