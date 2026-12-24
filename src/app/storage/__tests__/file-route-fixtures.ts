import path from "node:path";

import { expect, vi } from "vitest";
const { lockPaths, unlockPaths } = vi.hoisted(() => {
  const unlockPaths = vi.fn(async () => undefined);
  return { lockPaths: vi.fn(async (_nodeId?: string, _dest?: string, _source?: string) => unlockPaths), unlockPaths };
});
const operationLockMock = vi.hoisted(() => vi.fn<(...args: any[]) => any>(async () => async () => undefined));
// What the recycle bin hands out to be purged when it is emptied.
const purgeRootsMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/files/recycle-bin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/recycle-bin")>()),
  listRecycleBinRootsForPurge: purgeRootsMock,
}));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  tryAcquireAdvisoryLock: operationLockMock,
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
      count: vi.fn<(...args: any[]) => any>(async () => 0),
      findFirst: vi.fn<(...args: any[]) => any>(async () => null),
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
    auditLog: { create: vi.fn<(...args: any[]) => any>(async () => ({})) },
    shareLink: {
      findMany: vi.fn<(...args: any[]) => any>(async () => []),
      update: vi.fn<(...args: any[]) => any>(async () => ({})),
      updateMany: vi.fn<(...args: any[]) => any>(async () => ({ count: 0 })),
    },
    // A permanent delete purges version blobs before the cascade;
    // default to no versions so the purge is a no-op unless a test opts in.
    fileVersion: {
      findMany: vi.fn<(...args: any[]) => any>(async () => []),
      delete: vi.fn<(...args: any[]) => any>(async () => ({})),
    },
  };
  // Support both Prisma transaction forms: the array form ($transaction([...]))
  // and the interactive/callback form ($transaction(async (tx) => ...)). The
  // callback receives the same mock as the tx client (single in-memory store).
  prismaMock.$executeRaw = vi.fn<(...args: any[]) => any>(async () => 1);
  // The longest path below a folder: none.
  prismaMock.$queryRaw = vi.fn<(...args: any[]) => any>(async () => [{ bytes: null }]);
  prismaMock.$transaction = vi.fn(
    async (
      arg: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>),
    ) => (typeof arg === "function" ? arg(prismaMock) : Promise.all(arg)),
  );
  return {
  requirePermissionMock: vi.fn<(...args: any[]) => any>(async () => ({
    userId: "user-1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team-1",
    mustChangePassword: false,
  })),
  prismaMock,
  createFileEntryMock: vi.fn(),
  restoreFileEntryMock: vi.fn(),
  createRemoteDirectoryMock: vi.fn(),
  deleteRemoteFileMock: vi.fn(),
  renameRemoteFileMock: vi.fn(),
  mkdirMock: vi.fn(),
  rmdirMock: vi.fn<(...args: any[]) => any>(async () => undefined),
  lstatMock: vi.fn<(...args: any[]) => any>(async () => { throw Object.assign(new Error("not found"), { code: "ENOENT" }); }),
  rmMock: vi.fn<(...args: any[]) => any>(async () => undefined),
  unlinkMock: vi.fn(),
  renameExclusiveMock: vi.fn(),
  };
});

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async () => ({ session: await requirePermissionMock() }),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn<(...args: any[]) => any>(() => false),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/storage", async (importOriginal) => {
  const assertStorageAccess = vi.fn<(...args: any[]) => any>(async () => ({ allowed: true, storageNode: { id: "sn_team_alpha", userId: "u_1" } }));
  const releaseStorageQuotaGuard = vi.fn(async (decision?: { releaseQuotaGuard?: () => Promise<void> }) => {
    await decision?.releaseQuotaGuard?.();
  });
  return {
    ...await importOriginal<typeof import("@/lib/storage")>(),
    createFileEntry: createFileEntryMock,
    restoreFileEntry: restoreFileEntryMock,
    lockStorageFileOverwrite: lockPaths,
    lockStorageOperation: (nodeId: string) => operationLockMock("storage-file-operation", nodeId),
    localRootIdentity: async () => "local:root",
    localPathVersion: async () => "version",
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
  usesAgentOnly: () => false,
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
import { encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";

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

const { assertStorageAccess, storageAccessDeniedCopy } = await import("@/lib/storage");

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
        sshKey: { teamId: "team-1", privateKey: encryptSshPrivateKey("PRIVATE KEY") },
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
