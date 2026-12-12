import path from "node:path";

import { expect, vi } from "vitest";
const { lockPaths, unlockPaths } = vi.hoisted(() => {
  const unlockPaths = vi.fn(async () => undefined);
  return { lockPaths: vi.fn(async (_nodeId?: string, _dest?: string, _source?: string) => unlockPaths), unlockPaths };
});
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: lockPaths }));
const operationLockMock = vi.hoisted(() => vi.fn().mockResolvedValue(async () => undefined));
// What the recycle bin hands out to be purged when it is emptied (S3-P2-1).
const purgeRootsMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/files/recycle-bin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/recycle-bin")>()),
  listRecycleBinRootsForPurge: purgeRootsMock,
}));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  tryAcquireAdvisoryLock: operationLockMock,
}));
// The subtree lock of an operation (S3-P2-2), stood in for by the lock mock the cases below already steer:
// one that answers null is an operation still running on the same paths.
vi.mock("@/lib/storage/operation-lock", () => ({
  STORAGE_OPERATION_WAIT_MS: 8_000,
  lockStorageOperation: (nodeId: string) => operationLockMock("storage-file-operation", nodeId),
}));
/** LOCAL driver paths resolve through node:path — build expectations natively. */
const localPath = (...segments: string[]) => path.resolve("/srv/storage", ...segments);

const {
  requirePermissionMock,
  prismaMock,
  createFileEntryMock,
  restoreFileEntryMock,
  createRemoteDirectoryMock,
  deleteRemoteFileMock,
  renameRemoteFileMock,
  mkdirMock,
  rmdirMock,
  lstatMock,
  rmMock,
  unlinkMock,
  renameExclusiveMock,
} = vi.hoisted(() => {
  const prismaMock: any = {
    fileEntry: {
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    shareLink: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // A permanent delete purges version blobs before the cascade;
    // default to no versions so the purge is a no-op unless a test opts in.
    fileVersion: {
      findMany: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue({}),
    },
  };
  // Support both Prisma transaction forms: the array form ($transaction([...]))
  // and the interactive/callback form ($transaction(async (tx) => ...)). The
  // callback receives the same mock as the tx client (single in-memory store).
  prismaMock.$executeRaw = vi.fn().mockResolvedValue(1);
  prismaMock.$transaction = vi.fn(
    async (
      arg: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>),
    ) => (typeof arg === "function" ? arg(prismaMock) : Promise.all(arg)),
  );
  return {
  requirePermissionMock: vi.fn().mockResolvedValue({
    userId: "user-1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team-1",
    mustChangePassword: false,
  }),
  prismaMock,
  createFileEntryMock: vi.fn(),
  restoreFileEntryMock: vi.fn(),
  createRemoteDirectoryMock: vi.fn(),
  deleteRemoteFileMock: vi.fn(),
  renameRemoteFileMock: vi.fn(),
  mkdirMock: vi.fn(),
  rmdirMock: vi.fn().mockResolvedValue(undefined),
  lstatMock: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" })),
  rmMock: vi.fn().mockResolvedValue(undefined),
  unlinkMock: vi.fn(),
  renameExclusiveMock: vi.fn(),
  };
});

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async () => ({ session: await requirePermissionMock() }),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/storage/service", () => ({
  createFileEntry: createFileEntryMock,
  restoreFileEntry: restoreFileEntryMock,
  createStorageNode: vi.fn(),
  deleteStorageNode: vi.fn(),
  listStorageNodes: vi.fn(),
  updateLocalFileContent: vi.fn(),
  updateStorageNode: vi.fn(),
}));

vi.mock("@/lib/storage/access-control", async () => {
  const assertStorageAccess = vi.fn().mockResolvedValue({ allowed: true, storageNode: { id: "sn_team_alpha", userId: "u_1" } });
  const releaseStorageQuotaGuard = vi.fn(async (decision?: { releaseQuotaGuard?: () => Promise<void> }) => {
    await decision?.releaseQuotaGuard?.();
  });
  return {
    assertStorageAccess,
    lockStorageWriteAccess: vi.fn(async (input: { storageNodeId: string; relativePath: string; sourcePath?: string; withOperationLock?: boolean }) => {
      const decision = await assertStorageAccess(input);
      if (!decision?.allowed) return decision;
      let releaseOp: (() => Promise<void>) | null = null;
      if (input.withOperationLock) {
        const { tryAcquireAdvisoryLock, AdvisoryLockBusyError } = await import("@/lib/concurrency/advisory-lock");
        releaseOp = await tryAcquireAdvisoryLock("storage-file-operation", input.storageNodeId);
        if (!releaseOp) throw new AdvisoryLockBusyError("storage-file-operation", "held", null);
      }
      const releasePath = input.sourcePath !== undefined
        ? await lockPaths(input.storageNodeId, input.relativePath, input.sourcePath)
        : await lockPaths(input.storageNodeId, input.relativePath);
      return {
        ...decision,
        releaseQuotaGuard: async () => {
          try { await releasePath?.(); } finally {
            try { await releaseOp?.(); } finally { await decision.releaseQuotaGuard?.(); }
          }
        },
      };
    }),
    releaseStorageQuotaGuard,
  };
});

vi.mock("@/lib/server/service", () => ({
  listServerProfiles: vi.fn(),
}));

vi.mock("@/lib/ssh/client", () => ({
  // No symlinks on the mocked host: physical path == lexical path.
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  createRemoteDirectory: createRemoteDirectoryMock,
  deleteRemoteFile: deleteRemoteFileMock,
  listRemoteDirectory: vi.fn(async () => []),
  renameRemoteFile: renameRemoteFileMock,
  statRemoteEntry: vi.fn(async () => {
    throw Object.assign(new Error("no such file"), { code: 2 });
  }),
}));

vi.mock("@/lib/ssh/rename-exclusive", () => ({ renameLocalExclusive: renameExclusiveMock }));

vi.mock("@/lib/storage/local-identity", () => ({ localRootIdentity: async () => "local:root", localPathVersion: async () => "version" }));

vi.mock("node:fs/promises", () => ({
  mkdir: mkdirMock,
  rmdir: rmdirMock,
  rm: rmMock,
  unlink: unlinkMock,
  rename: vi.fn(),
  readdir: vi.fn(async () => []),
  lstat: lstatMock,
  default: {
    mkdir: mkdirMock,
    rm: rmMock,
    unlink: unlinkMock,
    rename: vi.fn(),
    readdir: vi.fn(async () => []),
    lstat: vi.fn(async () => {
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    }),
  },
}));

import { POST as folder } from "@/app/api/files/folders/route";
import { DELETE as softDelete, PATCH as rename } from "@/app/api/files/[id]/route";
import { POST as restore, DELETE as purge } from "@/app/api/files/recycle-bin/[id]/route";
import { DELETE as empty } from "@/app/api/files/recycle-bin/route";

function request(path: string, method: string, body: object, locale = "zh") {
  return new Request(`http://localhost/api/files/${path}`, {
    method,
    headers: { cookie: `vps-locale=${locale}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function responseBody(response: Response) {
  const body = await response.json();
  if (body.error) {
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(body.message).toBe(body.error);
  } else {
    expect(response.status).toBe(200);
  }
  return body;
}

async function createFolder(form: FormData) {
  return responseBody(await folder(request("folders", "POST", Object.fromEntries(form))));
}

async function emptyBin(form: FormData) {
  return responseBody(await empty(request("recycle-bin", "DELETE", Object.fromEntries(form))));
}

function entryRequest(form: FormData) {
  const { fileEntryId, ...body } = Object.fromEntries(form);
  const id = String(fileEntryId);
  return { id, body, context: { params: Promise.resolve({ id }) } };
}

async function renameEntry(form: FormData, locale = "zh") {
  const { id, body, context } = entryRequest(form);
  return responseBody(await rename(request(id, "PATCH", { ...body, operation: "rename" }, locale), context));
}

async function deleteEntry(form: FormData) {
  const { id, context } = entryRequest(form);
  return responseBody(await softDelete(request(id, "DELETE", {}), context));
}

async function restoreEntry(form: FormData, locale = "zh") {
  const { id, body, context } = entryRequest(form);
  return responseBody(await restore(request(`recycle-bin/${id}`, "POST", body, locale), context));
}

async function purgeEntry(form: FormData) {
  const { id, body, context } = entryRequest(form);
  return responseBody(await purge(request(`recycle-bin/${id}`, "DELETE", body), context));
}

const { assertStorageAccess } = await import("@/lib/storage/access-control");
const { storageAccessDeniedCopy } = await import("@/lib/storage/access-denied");

function entryForm(fileEntryId: string, extra?: Record<string, string>) {
  const formData = new FormData();
  formData.set("fileEntryId", fileEntryId);
  for (const [key, value] of Object.entries(extra ?? {}))
    formData.set(key, value);
  return formData;
}

function sftpEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    name: "old.txt",
    entryType: "FILE",
    relativePath: "docs/old.txt",
    storageNodeId: "node-sftp",
    storageNode: {
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      server: {
        host: "203.0.113.10",
        port: 22,
        username: "root",
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: "PRIVATE KEY" },
      },
    },
    ...overrides,
  };
}

export {
  localPath,
  requirePermissionMock,
  prismaMock,
  createFileEntryMock,
  createRemoteDirectoryMock,
  deleteRemoteFileMock,
  mkdirMock,
  rmdirMock,
  lstatMock,
  rmMock,
  assertStorageAccess,
  createFolder,
  operationLockMock,
  purgeRootsMock,
  restoreFileEntryMock,
  entryForm,
  sftpEntry,
  renameEntry,
  deleteEntry,
  restoreEntry,
  purgeEntry,
  emptyBin,
  lockPaths,
  unlockPaths,
  renameRemoteFileMock,
  unlinkMock,
  renameExclusiveMock,
  storageAccessDeniedCopy,
};
