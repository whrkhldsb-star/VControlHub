import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { ConflictError } from "@/lib/errors";
import type { StoragePublication } from "../drivers";
import { uploadStorageFile } from "../single-upload";

const mocks = vi.hoisted(() => ({
  storageNode: { findFirst: vi.fn() },
  fileEntry: {
    findFirst: vi.fn(async () => null), create: vi.fn(), update: vi.fn(),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  },
  lock: vi.fn(),
  release: vi.fn(),
  stageDirectory: vi.fn(),
  releaseAssembly: vi.fn(),
  publish: vi.fn(),
  stat: vi.fn(async () => null),
}));

vi.mock("@/lib/db", () => ({
  prisma: { storageNode: mocks.storageNode, fileEntry: mocks.fileEntry },
  isUniqueViolation: (error: { code: string }) => error.code === "P2002",
}));
vi.mock("@/lib/runtime/work-dirs", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/runtime/work-dirs")>(),
  uploadTmpDir: mocks.stageDirectory,
}));
vi.mock("../access-control", () => ({ lockStorageWriteAccess: mocks.lock, releaseStorageQuotaGuard: mocks.release }));
vi.mock("../archive-access", () => ({ assertNotRecycled: vi.fn(), assertCanonicalWritePath: vi.fn() }));
vi.mock("../file-versions", () => ({ snapshotFileVersionBeforeOverwrite: vi.fn() }));
vi.mock("../upload-chunks", () => ({ reserveUploadAssembly: async () => mocks.releaseAssembly }));
vi.mock("../fs-backend", () => ({ statBackingObject: mocks.stat }));
vi.mock("../file-content", async importOriginal => ({
  ...await importOriginal<typeof import("../file-content")>(),
  writeStorageFileFromLocalPath: mocks.publish,
}));

const session: SessionPayload = {
  userId: "user", username: "user", roles: ["admin"], currentTeamId: "team", mustChangePassword: false,
};
const written = { id: "mine", updatedAt: new Date(1_000) };
let root: string;
let loss: AbortController;

function upload() {
  const form = new FormData();
  form.set("storageNodeId", "node");
  form.set("relativePath", "notes.txt");
  form.set("ifExists", "fail");
  form.set("file", new File(["mine"], "notes.txt"));
  return uploadStorageFile(form, session, "en", 1_024);
}

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "vch-single-upload-"));
  mocks.stageDirectory.mockReturnValue(root);
  mocks.storageNode.findFirst.mockResolvedValue({ id: "node", driver: "LOCAL", basePath: root });
  mocks.fileEntry.create.mockResolvedValue(written);
  loss = new AbortController();
  mocks.lock.mockResolvedValue({ allowed: true, signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("publishes a create-only file once and removes its private name", async () => {
  expect(await upload()).toMatchObject({ status: 200, body: { ok: true } });
  expect(await readdir(root)).toEqual(["notes.txt"]);
  expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("mine");
});

it("keeps a file created between the absence check and publication, compensating only its own index", async () => {
  mocks.fileEntry.create.mockImplementationOnce(async () => {
    await writeFile(path.join(root, "notes.txt"), "winner", { flag: "wx" });
    return written;
  });
  expect(await upload()).toMatchObject({ status: 409, body: { code: "CONFLICT", targetExists: true } });
  expect(await readdir(root)).toEqual(["notes.txt"]);
  expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("winner");
  expect(mocks.fileEntry.deleteMany).toHaveBeenCalledWith({
    where: { ...written, storageNodeId: "node", relativePath: "notes.txt", isDeleted: false },
  });
});

it("refuses a concurrent first index insert instead of updating its winner", async () => {
  mocks.fileEntry.create.mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "P2002" }));
  expect(await upload()).toMatchObject({ status: 409, body: { targetExists: true } });
  expect(mocks.fileEntry.update).not.toHaveBeenCalled();
  expect(mocks.fileEntry.deleteMany).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
});

it("refuses a root changed while acquiring the lock before touching either location", async () => {
  mocks.storageNode.findFirst.mockResolvedValueOnce({ id: "node", driver: "LOCAL", basePath: path.join(root, "old") });
  await expect(upload()).rejects.toMatchObject({ status: 409 });
  expect(mocks.stat).not.toHaveBeenCalled();
  expect(mocks.fileEntry.create).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("refuses a changed inherited SSH endpoint even when the node path is unchanged", async () => {
  const node = { id: "node", driver: "SFTP", basePath: "/files" };
  mocks.storageNode.findFirst
    .mockResolvedValueOnce({ ...node, server: { host: "first.invalid" } })
    .mockResolvedValueOnce({ ...node, server: { host: "second.invalid" } });
  await expect(upload()).rejects.toMatchObject({ status: 409 });
  expect(mocks.stat).not.toHaveBeenCalled();
  expect(mocks.fileEntry.create).not.toHaveBeenCalled();
});

it("compensates the index and stops before publication when the path lock is lost", async () => {
  const lost = new ConflictError("lock lost");
  mocks.fileEntry.create.mockImplementationOnce(async () => {
    loss.abort(lost);
    return written;
  });
  await expect(upload()).rejects.toBe(lost);
  expect(mocks.fileEntry.deleteMany).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("requires remote absence at publication and compensates a refused WebDAV MOVE", async () => {
  mocks.storageNode.findFirst.mockResolvedValue({ id: "node", driver: "WEBDAV", basePath: "/" });
  mocks.publish.mockImplementationOnce(async (_node, _name, staged: string, options: StoragePublication) => {
    expect(await readFile(staged, "utf8")).toBe("mine");
    expect(options.expectedVersion).toBeNull();
    expect(options.guard?.signal).toBe(loss.signal);
    await options.beforePublish?.();
    throw Object.assign(new Error("precondition failed"), { status: 412 });
  });
  expect(await upload()).toMatchObject({ status: 409, body: { targetExists: true } });
  expect(mocks.fileEntry.deleteMany).toHaveBeenCalledOnce();
  expect(mocks.releaseAssembly).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
});

it("keeps an Agent refusal distinct from a name conflict", async () => {
  mocks.storageNode.findFirst.mockResolvedValue({ id: "node", driver: "AGENT", basePath: "/" });
  const busy = new ConflictError("draining");
  mocks.publish.mockRejectedValueOnce(busy);
  await expect(upload()).rejects.toBe(busy);
  expect(mocks.fileEntry.deleteMany).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
});

it("retains the index and reports uncertainty when ownership is lost after remote publication", async () => {
  mocks.storageNode.findFirst.mockResolvedValue({ id: "node", driver: "AGENT", basePath: "/", agentFileShare: { rootIdentity: "v2:root" } });
  mocks.publish.mockImplementationOnce(async (node, _name, _staged, options: StoragePublication) => {
    expect(node.expectedRoot).toBe("v2:root");
    await options.beforePublish?.();
    loss.abort(new ConflictError("lock lost"));
  });
  expect(await upload()).toMatchObject({ status: 500, body: { code: "FILE_OPERATION_UNCERTAIN" } });
  expect(mocks.fileEntry.deleteMany).not.toHaveBeenCalled();
  expect(mocks.releaseAssembly).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
});
