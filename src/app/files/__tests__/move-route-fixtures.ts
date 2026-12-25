import { beforeEach, expect, vi } from "vitest";

const { moveBackingObjectMock, fileEntryMock, shareLinkMock } = vi.hoisted(() => ({
  moveBackingObjectMock: vi.fn(),
  fileEntryMock: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    aggregate: vi.fn(),
  },
  shareLinkMock: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
}));

const auditUserAction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: vi.fn(async () => ({ session: {
    userId: "user-1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team-1",
    mustChangePassword: false,
  } })),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn(() => false),
}));

vi.mock("@/lib/db", () => {
  // Descendant paths are rewritten by one UPDATE; the same spy serves the root and the transaction client.
  const executeRaw = vi.fn(async () => 2);
  return {
    prisma: {
      fileEntry: fileEntryMock,
      storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/srv/storage", server: null })) },
      userStorageAccess: { findMany: vi.fn(async () => []) },
      shareLink: shareLinkMock,
      $executeRaw: executeRaw,
      // The longest path below a moved folder, in bytes.
      $queryRaw: vi.fn(async () => [{ bytes: 20 }]),
      $transaction: vi.fn(async (callback) => callback({ fileEntry: fileEntryMock, shareLink: shareLinkMock, $executeRaw: executeRaw })),
    },
  };
});

vi.mock("@/lib/storage/access-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/access-control")>()),
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
  moveBackingObject: moveBackingObjectMock,
  statBackingObject: vi.fn(async () => null),
}));
vi.mock("@/lib/storage/mutation-lock", () => ({
  lockStorageMove: vi.fn(async (nodeId: string) => ({
    nodeId, hasQuotaLock: true, signal: new AbortController().signal, assertHeld: vi.fn(), release: vi.fn(),
  })),
}));
// "Replace" on a move is a copy over the existing item followed by recycling the original.
const { copyFileEntryMock, executeDeleteFileMock } = vi.hoisted(() => ({ copyFileEntryMock: vi.fn(), executeDeleteFileMock: vi.fn() }));
vi.mock("@/lib/files/copy-operation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/copy-operation")>()),
  copyFileEntry: copyFileEntryMock,
}));
vi.mock("@/lib/files/delete-operation", () => ({ executeDeleteFile: executeDeleteFileMock }));

import { PATCH } from "@/app/api/files/[id]/route";
import { mockPrismaFindFirstById } from "@/test/prisma-mock";

const { prisma } = await import("@/lib/db");
const { assertStorageAccess } = await import("@/lib/storage/access-control");

const baseEntry = {
  id: "file-1",
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  name: "a.txt",
  relativePath: "team-a/a.txt",
  entryType: "FILE",
  storageNodeId: "node-1",
  storageNode: {
    id: "node-1",
    teamId: "team-1",
    driver: "SFTP" as const,
    basePath: "/srv/storage",
    host: null,
    port: null,
    username: null,
    server: {
      host: "203.0.113.10",
      port: 22,
      username: "root",
      connectionType: "SSH_KEY" as const,
      password: null,
      sshKey: { privateKey: "PRIVATE KEY" },
    },
  },
};

function mockEntryLookup(entry: unknown) {
  // Entry lookup uses where.id: string; collision probe uses where.id: { not }.
  mockPrismaFindFirstById(prisma.fileEntry.findFirst as never, entry);
}

async function moveFile(form: FormData) {
  const { fileEntryId, ...fields } = Object.fromEntries(form);
  const id = String(fileEntryId);
  const request = new Request(`http://localhost/api/files/${id}`, {
    method: "PATCH",
    headers: { cookie: "vps-locale=zh", "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "move", ...fields }),
  });
  const response = await PATCH(request, { params: Promise.resolve({ id }) });
  const body = await response.json();
  if (body.details?.needsReconcile) expect(response.status).toBe(409);
  else if (body.code === "FORBIDDEN") expect(response.status).toBe(403);
  else if (body.error) expect([400, 404, 409]).toContain(response.status);
  else expect(response.status).toBe(200);
  return body;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertStorageAccess).mockResolvedValue({ allowed: true });
  vi.mocked(prisma.fileEntry.findFirst).mockResolvedValue(null);
  shareLinkMock.findMany.mockResolvedValue([]);
  fileEntryMock.findMany.mockResolvedValue([]);
  moveBackingObjectMock.mockResolvedValue(undefined);
});

export {
  auditUserAction,
  moveBackingObjectMock,
  fileEntryMock,
  shareLinkMock,
  copyFileEntryMock,
  executeDeleteFileMock,
  prisma,
  assertStorageAccess,
  baseEntry,
  mockEntryLookup,
  moveFile,
};
