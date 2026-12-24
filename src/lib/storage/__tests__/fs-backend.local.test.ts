import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { localPathVersion, localRootIdentity } from "../local-identity";
import { openManagedLocalFile } from "../open-local-file";
import { createManagedFolder, deleteBackingObject } from "../fs-backend";

describe("createManagedFolder LOCAL filesystem", () => {
  let temporaryDirectory: string | undefined;

  afterEach(async () => {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      temporaryDirectory = undefined;
    }
  });

  it("creates a folder when the configured storage root does not exist yet", async () => {
    temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), "vcontrolhub-storage-"),
    );
    const basePath = path.join(temporaryDirectory, "missing-root");
    const relativePath = "first-folder";

    await createManagedFolder({
      storageNode: { driver: "LOCAL", basePath, host: null, port: null, username: null, hostKeySha256: null, server: null },
      relativePath,
    });

    expect((await stat(path.join(basePath, relativePath))).isDirectory()).toBe(
      true,
    );
    await expect(
      createManagedFolder({
        storageNode: { driver: "LOCAL", basePath, host: null, port: null, username: null, hostKeySha256: null, server: null },
        relativePath,
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("adopts an existing directory without gaining cleanup rights", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "vcontrolhub-storage-"));
    const node = { driver: "LOCAL", basePath: temporaryDirectory, host: null, port: null, username: null, hostKeySha256: null, server: null };
    await mkdir(path.join(temporaryDirectory, "existing"));
    expect(await createManagedFolder({ storageNode: node, relativePath: "existing", allowExisting: true })).toEqual({ created: false });
    await writeFile(path.join(temporaryDirectory, "file"), "");
    await expect(createManagedFolder({ storageNode: node, relativePath: "file", allowExisting: true })).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("removes only the same empty directory after an indexing failure", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "vcontrolhub-storage-"));
    const node = { driver: "LOCAL", basePath: temporaryDirectory, host: null, port: null, username: null, hostKeySha256: null, server: null };
    const { removeIfEmpty } = await createManagedFolder({ storageNode: node, relativePath: "created" });
    const target = path.join(temporaryDirectory, "created");
    await writeFile(path.join(target, "concurrent"), "keep");
    await expect(removeIfEmpty!()).rejects.toThrow();
    expect(await readFile(path.join(target, "concurrent"), "utf8")).toBe("keep");
    await unlink(path.join(target, "concurrent"));
    await rename(target, target + "-saved");
    await mkdir(target);
    await expect(removeIfEmpty!()).rejects.toThrow();
    expect((await stat(target)).isDirectory()).toBe(true);
    await rm(target, { recursive: true });
    await rename(target + "-saved", target);
    await removeIfEmpty!();
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("reports a conflict if a directory fills after the recycle preflight", async () => {
  const basePath = await mkdtemp(path.join(tmpdir(), "vch-rmdir-"));
  const node = { driver: "LOCAL", basePath, host: null, port: null, username: null, hostKeySha256: null, server: null };
  try {
    await mkdir(path.join(basePath, "folder"));
    await writeFile(path.join(basePath, "folder", "new"), "keep");
    await expect(deleteBackingObject({ storageNode: node, relativePath: "folder", isDirectory: true, emptyOnly: true, tolerateMissing: true }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(path.join(basePath, "folder", "new"), "utf8")).toBe("keep");
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

it("keeps unindexed members and deletes only the verified batch from its leaves up", async () => {
  const { deleteRecycledBackingObjects } = await import("../recycled-backing");
  const basePath = await mkdtemp(path.join(tmpdir(), "vch-recycle-"));
  const node = { driver: "LOCAL", basePath, host: null, port: null, username: null, hostKeySha256: null, server: null };
  const folder = { relativePath: "folder", entryType: "DIRECTORY", storageVersion: null as string | null, deletedAgentRoot: await localRootIdentity(basePath) };
  const nested = { ...folder, relativePath: "folder/sub" };
  const leaf = { ...nested, relativePath: "folder/sub/recycled.txt", entryType: "FILE" };
  const outsider = path.join(basePath, "folder/sub/unindexed.txt");
  try {
    await mkdir(path.join(basePath, nested.relativePath), { recursive: true });
    await writeFile(path.join(basePath, leaf.relativePath), "batch");
    for (const member of [folder, nested, leaf]) member.storageVersion = await localPathVersion(basePath, member.relativePath);
    await writeFile(outsider, "new");
    await expect(deleteRecycledBackingObjects(node, folder, [nested, leaf])).rejects.toMatchObject({ status: 409 });
    expect(await readFile(outsider, "utf8")).toBe("new");
    expect(await readFile(path.join(basePath, leaf.relativePath), "utf8")).toBe("batch");
    await unlink(outsider);
    await deleteRecycledBackingObjects(node, folder, [nested, leaf]);
    await expect(stat(path.join(basePath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(basePath, { recursive: true, force: true });
  }
});

it("empties a recycled folder holding a link and a stage a writer left, and never touches what the link points to", async () => {
  const { deleteRecycledBackingObjects } = await import("../recycled-backing");
  const basePath = await mkdtemp(path.join(tmpdir(), "vch-recycle-link-"));
  const elsewhere = await mkdtemp(path.join(tmpdir(), "vch-link-target-"));
  const node = { driver: "LOCAL", basePath, host: null, port: null, username: null, hostKeySha256: null, server: null };
  const folder = { relativePath: "release", entryType: "DIRECTORY", storageVersion: null as string | null, deletedAgentRoot: await localRootIdentity(basePath) };
  const leaf = { ...folder, relativePath: "release/app.js", entryType: "FILE" };
  try {
    await mkdir(path.join(basePath, folder.relativePath));
    await writeFile(path.join(basePath, leaf.relativePath), "batch");
    for (const member of [folder, leaf]) member.storageVersion = await localPathVersion(basePath, member.relativePath);
    await writeFile(path.join(elsewhere, "keep.txt"), "not in the bin");
    // A junction needs no privilege on Windows; elsewhere the type is ignored and it is a symbolic link.
    await symlink(elsewhere, path.join(basePath, "release/current"), "junction");
    await writeFile(path.join(basePath, "release/.vch-copy-0f.tmp"), "half a copy");
    await writeFile(path.join(basePath, "release/.vch-backup-1e"), "replaced bytes");
    await expect(deleteRecycledBackingObjects(node, folder, [leaf])).rejects.toMatchObject({ status: 409 });
    expect((await readdir(path.join(basePath, "release"))).sort()).toEqual([".vch-backup-1e", ".vch-copy-0f.tmp", "app.js", "current"]);

    await unlink(path.join(basePath, "release/.vch-backup-1e"));
    await deleteRecycledBackingObjects(node, folder, [leaf]);
    await expect(stat(path.join(basePath, "release"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(elsewhere, "keep.txt"), "utf8")).toBe("not in the bin");
  } finally {
    await rm(basePath, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

it("protects a replacement at the same relative path after a root or object change", async () => {
  const { deleteRecycledBackingObjects } = await import("../recycled-backing");
  const { rollbackPublishedCopy } = await import("../copy-rollback");
  const root = await mkdtemp(path.join(tmpdir(), "recycle-binding-"));
  const other = path.join(root, "other");
  try {
    await mkdir(other);
    const name = "report";
    await writeFile(path.join(root, name), "original");
    const previous = { relativePath: name, entryType: "FILE", deletedAgentRoot: await localRootIdentity(root), storageVersion: await localPathVersion(root, name) };
    const node = { driver: "LOCAL", basePath: other, host: null, port: null, username: null, hostKeySha256: null, server: null };
    await writeFile(path.join(other, name), "new root");
    await expect(deleteRecycledBackingObjects(node, previous, [])).rejects.toMatchObject({ status: 409 });
    expect(await readFile(path.join(other, name), "utf8")).toBe("new root");
    await rename(path.join(root, name), path.join(root, "saved"));
    await writeFile(path.join(root, name), "new occupant");
    await expect(rollbackPublishedCopy({ ...node, basePath: root }, name, previous.storageVersion)).rejects.toMatchObject({ status: 409 });
    expect(await readFile(path.join(root, name), "utf8")).toBe("new occupant");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("reads from the verified open descriptor when the public name is subsequently replaced", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "share-handle-"));
  try {
    await writeFile(path.join(root, "report"), "selected");
    const handle = await openManagedLocalFile(root, "report");
    try {
      await rename(path.join(root, "report"), path.join(root, "moved"));
      await writeFile(path.join(root, "report"), "later");
      expect(await handle.readFile("utf8")).toBe("selected");
    } finally { await handle.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
