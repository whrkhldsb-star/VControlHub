// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
vi.hoisted(async () => { process.env.FILE_VERSION_DIR = await (await import("node:fs/promises")).mkdtemp((await import("node:path")).join((await import("node:os")).tmpdir(), "vch-steps-aside-versions-")); });
vi.hoisted(() => { vi.stubEnv("DB_POOL_SIZE", "3"); });
afterAll(() => vi.unstubAllEnvs());
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { uploadStorageFile } from "../single-upload";
import { assertNotRecycled } from "../archive-access";
import { restoreFileEntry } from "../service-entries";
import { createStorageFolder } from "@/lib/files/create-folder";
import { executeDeleteFile } from "@/lib/files/delete-operation";
import { permanentlyDeleteEntry, restoreRecycledEntry } from "@/lib/files/recycle-operations";
import { getRecycleBinPage, recycleBinQuerySchema } from "@/lib/files/recycle-bin";

const t = (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key);

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a recycled object steps aside for a new one of its name", () => {
  const id = `steps-aside-${randomUUID()}`;
  let dir: string;
  const actor: SessionPayload = {
    userId: id, username: id, roles: [], permissions: ["storage:read", "storage:write", "storage:delete"],
    currentTeamId: id, mustChangePassword: false,
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    dir = await mkdtemp(join(tmpdir(), "vch-steps-aside-"));
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login" } });
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, driver: "LOCAL", basePath: dir } });
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await rm(dir, { recursive: true, force: true });
    await rm(process.env.FILE_VERSION_DIR!, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  async function upload(relativePath: string, content: string) {
    const form = new FormData();
    form.set("storageNodeId", id);
    form.set("relativePath", relativePath);
    form.set("file", new File([content], relativePath.split("/").at(-1)!, { type: "text/plain" }));
    return uploadStorageFile(form, actor, "en", 10_000_000);
  }
  async function makeFolder(currentPath: string, folderName: string) {
    const form = new FormData();
    form.set("storageNodeId", id);
    form.set("currentPath", currentPath);
    form.set("folderName", folderName);
    return createStorageFolder(actor, form, t);
  }
  const row = (relativePath: string) => prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath } });
  async function remove(relativePath: string) {
    const form = new FormData();
    form.set("fileEntryId", (await row(relativePath)).id);
    const result = await executeDeleteFile(actor, form);
    expect(result).toMatchObject({ success: expect.any(String) });
  }
  function binForm(entry: { id: string; deleteBatchId: string | null; updatedAt: Date }) {
    const form = new FormData();
    form.set("fileEntryId", entry.id);
    if (entry.deleteBatchId) form.set("deleteBatchId", entry.deleteBatchId);
    form.set("deletedAt", entry.updatedAt.toISOString());
    return form;
  }
  const bin = () => getRecycleBinPage(actor, recycleBinQuerySchema.parse({ nodeId: id }));

  it("[P2-1] uploads a file over its deleted namesake twice in a row and restores both generations beside it", async () => {
    expect((await upload("f05.txt", "first")).status).toBe(200);
    await remove("f05.txt");
    const first = await row("f05.txt");

    // The upload used to be refused with 409 until the old file was purged.
    expect((await upload("f05.txt", "second")).status).toBe(200);
    await remove("f05.txt");
    const second = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "f05.txt", isDeleted: true } });
    expect(second.id).not.toBe(first.id);
    expect((await upload("f05.txt", "third")).status).toBe(200);

    expect(await readFile(join(dir, "f05.txt"), "utf8")).toBe("third");
    const firstAside = await prisma.fileEntry.findUniqueOrThrow({ where: { id: first.id } });
    expect(firstAside).toMatchObject({ isDeleted: true, name: "f05.txt", recycledFromName: "f05.txt", relativePath: `.vcontrolhub-recycled-${first.id}` });
    // The bin shows the time of the delete: stepping aside is not a change.
    expect(firstAside.updatedAt.getTime()).toBe(first.updatedAt.getTime());
    expect(await readFile(join(dir, `.vcontrolhub-recycled-${first.id}`), "utf8")).toBe("first");
    expect(await readFile(join(dir, `.vcontrolhub-recycled-${second.id}`), "utf8")).toBe("second");

    const listed = (await bin()).entries.filter(entry => entry.name === "f05.txt");
    expect(listed.map(entry => entry.relativePath)).toEqual(["f05.txt", "f05.txt"]);

    const restoredFirst = await restoreRecycledEntry(actor, binForm(firstAside), t);
    expect(restoredFirst.success).toContain("storagePage.action.fileRestoredBeside");
    expect(restoredFirst.success).toContain("f05 (2).txt");
    const secondAside = await prisma.fileEntry.findUniqueOrThrow({ where: { id: second.id } });
    expect((await restoreRecycledEntry(actor, binForm(secondAside), t)).success).toContain("f05 (3).txt");

    expect(await readFile(join(dir, "f05 (2).txt"), "utf8")).toBe("first");
    expect(await readFile(join(dir, "f05 (3).txt"), "utf8")).toBe("second");
    expect(await readFile(join(dir, "f05.txt"), "utf8")).toBe("third");
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: first.id } }))
      .toMatchObject({ isDeleted: false, relativePath: "f05 (2).txt", name: "f05 (2).txt", recycledFromName: null });
    expect((await readdir(dir)).filter(name => name.startsWith(".vcontrolhub-recycled-"))).toEqual([]);
  });

  it("[P2-1] makes a folder over its deleted namesake with contents, restores it to its own name once that is free, and purges where it lies", async () => {
    expect(await makeFolder("", "pack")).toMatchObject({ success: expect.any(String) });
    expect(await makeFolder("pack", "sub")).toMatchObject({ success: expect.any(String) });
    for (const path of ["pack/a.txt", "pack/sub/b.txt"]) expect((await upload(path, `in ${path}`)).status).toBe(200);
    await remove("pack");
    const old = await row("pack");

    // The new folder used to be refused until the old one was purged.
    expect(await makeFolder("", "pack")).toMatchObject({ success: expect.any(String) });

    const aside = `.vcontrolhub-recycled-${old.id}`;
    expect(await readFile(join(dir, aside, "sub", "b.txt"), "utf8")).toBe("in pack/sub/b.txt");
    expect(await readdir(join(dir, "pack"))).toEqual([]);
    expect(await prisma.fileEntry.findMany({ where: { storageNodeId: id, deleteBatchId: old.deleteBatchId }, select: { relativePath: true }, orderBy: { relativePath: "asc" } }))
      .toEqual([aside, `${aside}/a.txt`, `${aside}/sub`, `${aside}/sub/b.txt`].map(relativePath => ({ relativePath })));
    const listed = (await bin()).entries.find(entry => entry.id === old.id);
    expect(listed).toMatchObject({ name: "pack", relativePath: "pack", childCount: 3 });

    // The new folder goes, so the old one comes back under its own name.
    await remove("pack");
    const newer = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "pack", isDeleted: true } });
    const restored = await restoreRecycledEntry(actor, binForm(await prisma.fileEntry.findUniqueOrThrow({ where: { id: old.id } })), t);
    expect(restored.success).toContain("storagePage.action.fileRestored ");
    expect(await readFile(join(dir, "pack", "sub", "b.txt"), "utf8")).toBe("in pack/sub/b.txt");
    expect(await prisma.fileEntry.count({ where: { storageNodeId: id, relativePath: { startsWith: "pack" }, isDeleted: false } })).toBe(4);

    // The newer empty folder stepped aside for the restore: purging it removes the hidden folder only.
    const newerAside = await prisma.fileEntry.findUniqueOrThrow({ where: { id: newer.id } });
    expect(newerAside.relativePath).toBe(`.vcontrolhub-recycled-${newer.id}`);
    expect(await permanentlyDeleteEntry(actor, binForm(newerAside), t)).toMatchObject({ success: expect.any(String) });
    expect((await readdir(dir)).filter(name => name.startsWith(".vcontrolhub-recycled-"))).toEqual([]);
    expect(await readFile(join(dir, "pack", "a.txt"), "utf8")).toBe("in pack/a.txt");
  });

  it("[R4-1] does not make an object live under its hidden name when a write took its name since the restore began", async () => {
    await upload("raced.txt", "old");
    await remove("raced.txt");
    const seen = await row("raced.txt");
    // Between the restore's first look and its locks somebody writes the same name, and the old one steps aside.
    expect((await upload("raced.txt", "new")).status).toBe(200);
    await expect(restoreFileEntry({ fileEntryId: seen.id }, actor, { deleteBatchId: seen.deleteBatchId })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: seen.id } })).toMatchObject({ isDeleted: true, recycledFromName: "raced.txt" });
    // Asked again, the restore knows where it lies.
    expect((await restoreRecycledEntry(actor, binForm(await prisma.fileEntry.findUniqueOrThrow({ where: { id: seen.id } })), t)).success).toContain("raced (2).txt");
    expect(await readFile(join(dir, "raced (2).txt"), "utf8")).toBe("old");
  });

  it("[R4-7] restores what a folder took to the bin with that folder only, also after the folder stepped aside", async () => {
    await makeFolder("", "season");
    await upload("season/plan.txt", "plan");
    await remove("season");
    const child = await row("season/plan.txt");
    expect(await makeFolder("", "season")).toMatchObject({ success: expect.any(String) });
    const aside = await prisma.fileEntry.findUniqueOrThrow({ where: { id: child.id } });
    expect(aside.relativePath).toMatch(/^\.vcontrolhub-recycled-.+\/plan\.txt$/);
    expect((await restoreRecycledEntry(actor, binForm(aside), t)).error).toBeTruthy();
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: child.id } })).toMatchObject({ isDeleted: true, relativePath: aside.relativePath });
    expect(await readdir(join(dir, "season"))).toEqual([]);
  });

  it("[R4-3] keeps refusing the name while the storage's disk is away: an empty mount point says nothing about the object", async () => {
    await upload("mounted.txt", "kept");
    await remove("mounted.txt");
    const before = await row("mounted.txt");
    await rename(dir, `${dir}-away`);
    await mkdir(dir);
    try {
      await expect(upload("mounted.txt", "beside")).rejects.toMatchObject({ status: 409 });
      expect(await readdir(dir)).toEqual([]);
      expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({ relativePath: "mounted.txt", isDeleted: true, recycledFromName: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rename(`${dir}-away`, dir);
    }
    expect((await upload("mounted.txt", "new")).status).toBe(200);
  });

  it("[P2-1] still refuses a name below a recycled folder, naming the entry the bin lists", async () => {
    expect(await makeFolder("", "docs")).toMatchObject({ success: expect.any(String) });
    expect((await upload("docs/kept.txt", "kept")).status).toBe(200);
    await remove("docs");
    const folder = await row("docs");
    await expect(upload("docs/new.txt", "new")).rejects.toMatchObject({ status: 409, details: { recycleBinEntryId: folder.id } });
    expect(await readFile(join(dir, "docs", "kept.txt"), "utf8")).toBe("kept");
    const only = await getRecycleBinPage(actor, recycleBinQuerySchema.parse({ nodeId: id, entry: folder.id }));
    expect(only.entries.map(entry => entry.id)).toEqual([folder.id]);
  });

  it("[P2-1] finishes a step aside that stopped between the rename and the rows", async () => {
    expect((await upload("crash.txt", "before the crash")).status).toBe(200);
    await remove("crash.txt");
    const recycled = await row("crash.txt");
    // The process ended after the driver renamed: the bytes are under the hidden name, the row still names the path.
    await rename(join(dir, "crash.txt"), join(dir, `.vcontrolhub-recycled-${recycled.id}`));

    expect((await upload("crash.txt", "after the crash")).status).toBe(200);
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: recycled.id } }))
      .toMatchObject({ isDeleted: true, relativePath: `.vcontrolhub-recycled-${recycled.id}`, recycledFromName: "crash.txt" });
    expect(await readFile(join(dir, `.vcontrolhub-recycled-${recycled.id}`), "utf8")).toBe("before the crash");
    expect(await readFile(join(dir, "crash.txt"), "utf8")).toBe("after the crash");
  });

  it("[P2-1] does not restore into a folder that went to the bin since, nor move what that folder holds", async () => {
    expect(await makeFolder("", "grp")).toMatchObject({ success: expect.any(String) });
    expect((await upload("grp/one.txt", "older")).status).toBe(200);
    await remove("grp/one.txt");
    const older = await row("grp/one.txt");
    expect((await upload("grp/one.txt", "newer")).status).toBe(200);
    const newer = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: id, relativePath: "grp/one.txt", isDeleted: false } });
    await remove("grp");

    const result = await restoreRecycledEntry(actor, binForm(await prisma.fileEntry.findUniqueOrThrow({ where: { id: older.id } })), t);
    // The folder it came from is named, so the person knows what to restore first.
    expect(result.error).toContain("/grp");
    // The newer file went to the bin with its folder and stays part of that delete, where it was.
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: newer.id } })).toMatchObject({ isDeleted: true, relativePath: "grp/one.txt" });
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: older.id } })).toMatchObject({ relativePath: `grp/.vcontrolhub-recycled-${older.id}` });
    expect(await readFile(join(dir, "grp", "one.txt"), "utf8")).toBe("newer");
  });

  it("[P2-1] leaves an object that changed on the disk where it is and refuses", async () => {
    expect((await upload("changed.txt", "deleted bytes")).status).toBe(200);
    await remove("changed.txt");
    const recycled = await row("changed.txt");
    // Something outside the hub replaced the file after the delete: it is not the object the bin holds.
    await rm(join(dir, "changed.txt"));
    await mkdir(join(dir, "changed.txt"));
    await expect(assertNotRecycled(id, "changed.txt", "create", "LOCAL")).rejects.toMatchObject({ status: 409, details: { recycleBinEntryId: recycled.id } });
    expect(await prisma.fileEntry.findUniqueOrThrow({ where: { id: recycled.id } })).toMatchObject({ relativePath: "changed.txt", recycledFromName: null });
    await rm(join(dir, "changed.txt"), { recursive: true });
    await writeFile(join(dir, "changed.txt"), "deleted bytes");
  });
});
