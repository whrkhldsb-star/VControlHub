// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The common setup clears DB_POOL_SIZE; both nodes' locks and each file's write lock hold a connection at once.
vi.hoisted(() => { vi.stubEnv("DB_POOL_SIZE", "6"); });
afterAll(() => vi.unstubAllEnvs());

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { syncLocalDirectoryEntries } from "@/lib/storage";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { FILE_OPERATION_JOB_TYPE } from "../operation-schema";
import { runFileOperationWorkerOnce } from "../operation-job";
import { transferFileEntry, type TransferInput } from "../transfer-operation";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Every file under `root`, relative, with forward slashes. */
async function tree(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(relative);
    if (entry.isDirectory()) out.push(...await tree(root, relative));
  }
  return out.sort();
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("copy and move to another storage node (two LOCAL nodes)", () => {
  const id = randomUUID();
  const source = `w9l-src-${id}`;
  const target = `w9l-dst-${id}`;
  const session: SessionPayload = { userId: id, username: `w9l-${id}`, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  let roots: { source: string; target: string };
  let folderId: string;

  beforeEach(async () => {
    assertDisposableTestDatabase();
    roots = { source: await mkdtemp(join(tmpdir(), "w9l-src-")), target: await mkdtemp(join(tmpdir(), "w9l-dst-")) };
    await mkdir(join(roots.source, "docs/sub"), { recursive: true });
    await writeFile(join(roots.source, "docs/a.txt"), "alpha");
    await writeFile(join(roots.source, "docs/sub/b.txt"), "bravo-bravo");
    await prisma.team.create({ data: { id, name: `w9l-${id}`, slug: `w9l-${id}` } });
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    await prisma.user.create({ data: { id, username: `w9l-${id}`, passwordHash: "unused", mustChangePassword: false, currentTeamId: id, roles: { create: { roleId: admin.id } } } });
    await prisma.storageNode.createMany({ data: [
      { id: source, name: "w9l source", basePath: roots.source, driver: "LOCAL", teamId: id },
      { id: target, name: "w9l target", basePath: roots.target, driver: "LOCAL", teamId: id },
    ] });
    folderId = randomUUID();
    await prisma.fileEntry.createMany({ data: [
      { id: folderId, storageNodeId: source, name: "docs", relativePath: "docs", entryType: "DIRECTORY" },
      { storageNodeId: source, name: "a.txt", relativePath: "docs/a.txt", entryType: "FILE", size: BigInt(5), checksumSha256: sha("alpha") },
      { storageNodeId: source, name: "sub", relativePath: "docs/sub", entryType: "DIRECTORY" },
      { storageNodeId: source, name: "b.txt", relativePath: "docs/sub/b.txt", entryType: "FILE", size: BigInt(11) },
    ] });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.job.deleteMany({ where: { createdBy: id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.fileVersion.deleteMany({ where: { fileEntry: { storageNodeId: { in: [source, target] } } } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: { in: [source, target] } } });
    await prisma.userStorageAccess.deleteMany({ where: { userId: id } });
    await prisma.storageNode.deleteMany({ where: { id: { in: [source, target] } } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await rm(roots.source, { recursive: true, force: true });
    await rm(roots.target, { recursive: true, force: true });
  });

  const transfer = (overrides: Partial<TransferInput> = {}) => transferFileEntry({
    session, fileEntryId: folderId, targetNodeId: target, targetDir: ".", policy: "rename", move: false, locale: "en",
    lockWaitMs: 2_000, bytes: { add: () => undefined }, ...overrides,
  });
  const liveSource = () => prisma.fileEntry.count({ where: { storageNodeId: source, isDeleted: false } });
  const targetRows = () => prisma.fileEntry.findMany({ where: { storageNodeId: target }, orderBy: { relativePath: "asc" } });

  it("copies a folder with everything in it, each file compared and indexed with its checksum", async () => {
    let bytes = 0;
    const outcome = await transfer({ bytes: { add: count => { bytes += count; } } });
    expect(outcome).toMatchObject({ path: "docs", skipped: false, copied: 4 });
    expect(bytes).toBe(16);
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    expect(await readFile(join(roots.target, "docs/sub/b.txt"), "utf8")).toBe("bravo-bravo");
    const rows = await targetRows();
    expect(rows.map(row => [row.relativePath, row.checksumSha256])).toEqual([
      ["docs", null], ["docs/a.txt", sha("alpha")], ["docs/sub", null], ["docs/sub/b.txt", sha("bravo-bravo")],
    ]);
    expect(await liveSource()).toBe(4);
  });

  it("keeps the checksums it recorded when the destination is listed afterwards", async () => {
    await transfer();
    for (const relativePath of ["docs", "docs/sub"]) {
      expect((await syncLocalDirectoryEntries({ node: { id: target, driver: "LOCAL", basePath: roots.target }, relativePath })).errors).toEqual([]);
    }
    const files = (await targetRows()).filter(row => row.entryType === "FILE");
    expect(files.map(row => [row.relativePath, row.checksumSha256])).toEqual([["docs/a.txt", sha("alpha")], ["docs/sub/b.txt", sha("bravo-bravo")]]);
    expect(files.every(row => row.storageVersion)).toBe(true);
  });

  it("copies and moves a single file into the other node's top folder", async () => {
    const file = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: source, relativePath: "docs/a.txt" } });
    expect(await transfer({ fileEntryId: file.id })).toMatchObject({ path: "a.txt", copied: 1 });
    expect(await transfer({ fileEntryId: file.id, move: true })).toMatchObject({ path: "a (1).txt" });
    expect(await tree(roots.target)).toEqual(["a (1).txt", "a.txt"]);
    expect(await readFile(join(roots.target, "a.txt"), "utf8")).toBe("alpha");
    expect((await targetRows()).map(row => row.checksumSha256)).toEqual([sha("alpha"), sha("alpha")]);
    expect((await prisma.fileEntry.findUniqueOrThrow({ where: { id: file.id } })).isDeleted).toBe(true);
  });

  it("moves a folder: the source goes to the recycle bin only once everything arrived, and its bytes stay", async () => {
    const outcome = await transfer({ move: true });
    expect(outcome.path).toBe("docs");
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    expect(await liveSource()).toBe(0);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: source, isDeleted: true } })).toBe(4);
    expect(await readFile(join(roots.source, "docs/a.txt"), "utf8")).toBe("alpha");
  });

  it("moves a folder in which a crash left one of the platform's hidden files, without that file", async () => {
    await writeFile(join(roots.source, `docs/.vch-transfers-${"a".repeat(32)}`), "half a file");
    expect((await transfer({ move: true })).path).toBe("docs");
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    expect(await liveSource()).toBe(0);
  });

  it("copies a file that a program on the server rewrote in place, whatever checksum the index still has", async () => {
    await writeFile(join(roots.source, "docs/a.txt"), "ALPHA");
    const later = new Date(Date.now() + 60_000);
    await utimes(join(roots.source, "docs/a.txt"), later, later);
    expect(await transfer()).toMatchObject({ path: "docs", copied: 4 });
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("ALPHA");
    expect((await targetRows()).find(row => row.relativePath === "docs/a.txt")?.checksumSha256).toBe(sha("ALPHA"));
  });

  it("refuses bytes that differ from the checksum of a file nobody wrote since", async () => {
    await writeFile(join(roots.source, "docs/a.txt"), "ALPHA");
    const before = new Date(Date.now() - 60_000);
    await utimes(join(roots.source, "docs/a.txt"), before, before);
    await expect(transfer()).rejects.toThrow(/changed/i);
    expect(await liveSource()).toBe(4);
  });

  it("settles a move whose worker ended after the source was recycled and before it could say so", async () => {
    let arrived = false;
    const moved = await transfer({ move: true, onArrived: async () => { arrived = true; } });
    expect(arrived).toBe(true);
    const since = new Date(Date.now() - 1_000);
    expect(await transfer({ move: true, resume: { root: moved.path, since, arrived: true } })).toMatchObject({ path: "docs", skipped: false });
    // Without that mark the source may have been deleted by a person before everything had arrived.
    await expect(transfer({ move: true, resume: { root: moved.path, since } })).rejects.toThrow();
  });

  it("moves a folder with a file the index does not know yet, indexing it first so it goes to the bin too", async () => {
    await writeFile(join(roots.source, "docs/sub/new.txt"), "not indexed yet");
    expect((await transfer({ move: true })).copied).toBe(5);
    expect(await readFile(join(roots.target, "docs/sub/new.txt"), "utf8")).toBe("not indexed yet");
    expect(await liveSource()).toBe(0);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: source, isDeleted: true } })).toBe(5);
  });

  it.each([
    { policy: "skip" as const, path: "docs", content: "old", versions: 0 },
    { policy: "rename" as const, path: "docs (1)", content: "old", versions: 0 },
    { policy: "overwrite" as const, path: "docs", content: "alpha", versions: 1 },
  ])("answers a folder of that name with the same choices as a copy within a node ($policy)", async ({ policy, path, content, versions }) => {
    await mkdir(join(roots.target, "docs"));
    await writeFile(join(roots.target, "docs/a.txt"), "old");
    await prisma.fileEntry.createMany({ data: [
      { storageNodeId: target, name: "docs", relativePath: "docs", entryType: "DIRECTORY" },
      { storageNodeId: target, name: "a.txt", relativePath: "docs/a.txt", entryType: "FILE", size: BigInt(3) },
    ] });
    const outcome = await transfer({ policy });
    expect(outcome.path).toBe(path);
    expect(outcome.skipped).toBe(policy === "skip");
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe(content);
    if (policy === "rename") expect(await readFile(join(roots.target, "docs (1)/a.txt"), "utf8")).toBe("alpha");
    expect(await prisma.fileVersion.count({ where: { fileEntry: { storageNodeId: target } } })).toBe(versions);
  });

  it("stops halfway on request: what arrived is complete, nothing is half-written, the moved source stays whole", async () => {
    const stop = new AbortController();
    const moved = transfer({
      move: true, signal: stop.signal,
      onProgress: async done => { if (done === 2) stop.abort(new Error("Stopped on request")); },
    });
    await expect(moved).rejects.toThrow(/2 of 4 items arrived in \/docs before the move stopped.*Stopped on request/);
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt"]);
    expect(await liveSource()).toBe(4);
  });

  it("refuses a file the target quota cannot hold and writes no file", async () => {
    const limited: SessionPayload = { ...session, roles: [], permissions: ["storage:read", "storage:write", "storage:delete"] };
    await prisma.userStorageAccess.createMany({ data: [
      { userId: id, storageNodeId: source, pathPrefix: "", canRead: true, canWrite: true, canDelete: true },
      { userId: id, storageNodeId: target, pathPrefix: "", canRead: true, canWrite: true, canDelete: false, quotaBytes: BigInt(4) },
    ] });
    await expect(transfer({ session: limited, move: true })).rejects.toThrow(/1 of 4 items arrived/);
    expect((await tree(roots.target)).filter(path => path.endsWith(".txt"))).toEqual([]);
    expect(await liveSource()).toBe(4);
  });

  it("leaves nothing under its final name when the target dies in the middle, and keeps the moved source", async () => {
    const storage = await import("@/lib/storage");
    const publish = storage.writeStorageFileFromLocalPath;
    vi.spyOn(storage, "writeStorageFileFromLocalPath").mockImplementation(async (node, relativePath, ...rest) => {
      if (relativePath.endsWith("b.txt")) throw new Error("connection reset by the target");
      return publish(node, relativePath, ...rest);
    });
    await expect(transfer({ move: true })).rejects.toThrow(/3 of 4 items arrived.*connection reset by the target/);
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub"]);
    expect(await liveSource()).toBe(4);
  });

  it("does not write a file that changed while it was read, and keeps the moved source", async () => {
    let seen = 0;
    const outcome = transfer({
      move: true,
      bytes: { add: count => {
        seen += count;
        // b.txt is being read: someone appends to it on the source.
        if (seen === 16) appendFileSync(join(roots.source, "docs/sub/b.txt"), "!");
      } },
    });
    await expect(outcome).rejects.toThrow(/changed while it was being copied/);
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub"]);
    expect(await liveSource()).toBe(4);
  });

  it("is taken over by a second worker, which compares what arrived instead of writing it twice", async () => {
    // The first worker stopped after a.txt; its saved progress names the destination it chose.
    const since = new Date(Date.now() - 1_000).toISOString();
    const stop = new AbortController();
    await transfer({ move: true, signal: stop.signal, onProgress: async done => { if (done === 2) stop.abort(); } }).catch(() => undefined);
    const arrived = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: target, relativePath: "docs/a.txt" } });
    const requestId = randomUUID();
    await prisma.job.create({ data: {
      id: requestId, type: FILE_OPERATION_JOB_TYPE, title: "move 1", createdBy: id, teamId: id, status: "RUNNING",
      attempts: 1, maxAttempts: 3, workerId: "crashed", leaseExpiresAt: new Date(Date.now() - 60_000),
      payload: { requestId, action: "move", fileEntryIds: [folderId], requestedFileEntryIds: [folderId], targetDir: ".", targetNodeId: target, policy: "rename", locale: "en" },
      result: { items: [{ id: folderId, state: "running", path: "docs", since }] },
    } });
    expect(await runFileOperationWorkerOnce("test")).toBeTruthy();
    const job = await prisma.job.findUniqueOrThrow({ where: { id: requestId } });
    expect(job.status).toBe("COMPLETED");
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    const again = await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: target, relativePath: "docs/a.txt" } });
    expect(again.updatedAt).toEqual(arrived.updatedAt);
    expect(await liveSource()).toBe(0);
  });

  it("goes on with a folder and a file its predecessor had put there before it could index them, and leaves somebody's own file alone", async () => {
    const resume = { root: "docs", since: new Date(Date.now() - 1_000) };
    await mkdir(join(roots.target, "docs"));
    await writeFile(join(roots.target, "docs/a.txt"), "alpha");
    await expect(transfer({ move: true, resume })).resolves.toMatchObject({ path: "docs", skipped: false });
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    // Read, not published here: no version is known to be the one read, so no checksum speaks for it.
    expect(await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: target, relativePath: "docs/a.txt" } })).toMatchObject({ size: BigInt(5), checksumSha256: null, storageVersion: null });
    expect(await prisma.fileEntry.findFirstOrThrow({ where: { storageNodeId: target, relativePath: "docs/sub/b.txt" } })).toMatchObject({ checksumSha256: sha("bravo-bravo") });
    expect(await liveSource()).toBe(0);
  });

  it("does not replace a file that is not its own when it takes a job over, and keeps the moved source", async () => {
    await mkdir(join(roots.target, "docs"));
    await writeFile(join(roots.target, "docs/a.txt"), "mine!");
    await expect(transfer({ move: true, resume: { root: "docs", since: new Date(Date.now() - 1_000) } })).rejects.toThrow(/docs\/a\.txt/);
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("mine!");
    expect(await liveSource()).toBe(4);
  });

  it.each(["skip", "rename"] as const)("keeps a later indexed file and the source on a resumed %s move", async policy => {
    await mkdir(join(roots.target, "docs"));
    await writeFile(join(roots.target, "docs/a.txt"), "mine!");
    await syncLocalDirectoryEntries({ node: { id: target, driver: "LOCAL", basePath: roots.target }, relativePath: "docs" });
    expect((await targetRows()).some(row => row.relativePath === "docs/a.txt")).toBe(true);
    await expect(transfer({ policy, move: true, resume: { root: "docs", since: new Date(0) } })).rejects.toThrow(/docs\/a\.txt/);
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("mine!");
    expect(await liveSource()).toBe(4);
  });

  it("checks the actual destination bytes before a takeover can recycle a moved source", async () => {
    await transfer();
    // An outside writer replaced the destination with a file of the same size between attempts.
    await writeFile(join(roots.target, "docs/a.txt"), "mine!");
    await expect(transfer({ move: true, resume: { root: "docs", since: new Date(0) } })).rejects.toThrow(/docs\/a\.txt/);
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("mine!");
    expect(await liveSource()).toBe(4);
  });

  it("continues after a predecessor adopted a matching file without a versioned checksum", async () => {
    await mkdir(join(roots.target, "docs"));
    await writeFile(join(roots.target, "docs/a.txt"), "alpha");
    const resume = { root: "docs", since: new Date(0) };
    await transfer({ resume });
    const adopted = (await targetRows()).find(row => row.relativePath === "docs/a.txt")!;
    expect(adopted.checksumSha256).toBeNull();
    await expect(transfer({ move: true, resume })).resolves.toMatchObject({ copied: 4 });
    expect((await targetRows()).find(row => row.id === adopted.id)?.updatedAt).toEqual(adopted.updatedAt);
    expect(await liveSource()).toBe(0);
  });

  it("still publishes a replacement on takeover when overwrite was requested", async () => {
    await transfer();
    await writeFile(join(roots.target, "docs/a.txt"), "mine!");
    await transfer({ policy: "overwrite", move: true, resume: { root: "docs", since: new Date(0) } });
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("alpha");
    expect(await liveSource()).toBe(0);
  });

  it("clears what a crashed worker left half-written before it writes that file again", async () => {
    const requestId = randomUUID();
    await mkdir(join(roots.target, "docs"));
    await prisma.fileEntry.create({ data: { storageNodeId: target, name: "docs", relativePath: "docs", entryType: "DIRECTORY" } });
    const leftover = `.vch-transfers-${sha(`${requestId}\0${target}\0docs/a.txt`).slice(0, 32)}`;
    await writeFile(join(roots.target, "docs", leftover), "alp");
    await prisma.job.create({ data: {
      id: requestId, type: FILE_OPERATION_JOB_TYPE, title: "copy 1", createdBy: id, teamId: id, status: "RUNNING",
      attempts: 1, maxAttempts: 3, workerId: "crashed", leaseExpiresAt: new Date(Date.now() - 60_000),
      payload: { requestId, action: "copy", fileEntryIds: [folderId], requestedFileEntryIds: [folderId], targetDir: ".", targetNodeId: target, policy: "rename", locale: "en" },
      result: { items: [{ id: folderId, state: "running", path: "docs", since: new Date(Date.now() - 1_000).toISOString() }] },
    } });
    expect(await runFileOperationWorkerOnce("test")).toBeTruthy();
    expect((await prisma.job.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("COMPLETED");
    expect(await tree(roots.target)).toEqual(["docs", "docs/a.txt", "docs/sub", "docs/sub/b.txt"]);
    expect(await readFile(join(roots.target, "docs/a.txt"), "utf8")).toBe("alpha");
  });
});
