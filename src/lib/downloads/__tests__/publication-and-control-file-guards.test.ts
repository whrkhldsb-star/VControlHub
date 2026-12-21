// @vitest-environment jsdom
import { type ReactElement } from "react";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
  fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  userStorageAccess: { findMany: vi.fn() }, storageNode: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  shareLink: { create: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  shareAccessLog: { findMany: vi.fn(), groupBy: vi.fn() }, user: { findUnique: vi.fn() },
  mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  mediaItem: { upsert: vi.fn(), createMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
  syncJob: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() }, syncLog: { create: vi.fn() },
  server: { findMany: vi.fn() }, downloadTask: { updateMany: vi.fn() },
}));
const m = vi.hoisted(() => ({
  actor: null as SessionPayload | null, token: vi.fn(), tokenOwner: vi.fn(), node: vi.fn(), lock: vi.fn(),
  free: vi.fn(), shaRead: vi.fn(), stat: vi.fn(), remoteStat: vi.fn(), rename: vi.fn(), unlink: vi.fn(),
  index: vi.fn(), publication: vi.fn(), remote: vi.fn(), agent: vi.fn(), recycle: vi.fn(),
  readable: vi.fn(), after: vi.fn(), release: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/authorization", async original => ({ ...await original<typeof import("@/lib/auth/authorization")>(), requirePermission: async () => m.actor }));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: () => m.actor }));
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/archive-access", async original => ({ ...await original<typeof import("@/lib/storage/archive-access")>(), assertNotRecycled: m.recycle }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/downloads/helpers", async original => ({ ...await original<typeof import("@/lib/downloads/helpers")>(), indexDownloadedFileEntry: m.index }));
vi.mock("@/lib/downloads/publication-lock", () => ({ lockDownloadPublication: m.publication }));
vi.mock("@/lib/server/inventory", () => ({ readableBoundDriveIds: m.readable }));
vi.mock("@/lib/i18n/translations", async original => ({ ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en" }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));
import DownloadsPage from "@/app/downloads/page";
import { DownloadsClient } from "@/app/downloads/downloads-client";
import { directEndpointIdentity } from "@/lib/downloads/direct-identity";
import { completeDirectDownload } from "@/lib/downloads/direct-publication";
import { probeDirectDownloadRemote } from "@/lib/downloads/reconcile";
import { buildDirectDownloadCommand, buildDirectDownloadStopCommand, directLaunchProbeCommand, getDirectDownloadLogCommand, publishDirectDownloadCommand } from "@/lib/downloads/remote-command";
import { ConflictError } from "@/lib/errors";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };
const server = { id: "srv", teamId: "team", username: "user", host: "fixture.invalid", port: 22, hostKeySha256: null, storageNode: node };

beforeEach(() => {
  vi.resetAllMocks();
  m.actor = actor;
  db.$transaction.mockImplementation(async fn => Array.isArray(fn) ? Promise.all(fn) : fn(db));
  db.storageNode.findFirst.mockResolvedValue(node);
  db.userStorageAccess.findMany.mockResolvedValue([]);
  db.fileEntry.findFirst.mockResolvedValue(null);
  db.fileEntry.updateMany.mockResolvedValue({ count: 1 });
  db.shareLink.findMany.mockResolvedValue([]);
  m.node.mockResolvedValue({ node, credentials: {} });
  m.lock.mockResolvedValue({ nodeId: node.id, hasQuotaLock: true, release: m.release });
  m.remoteStat.mockResolvedValue({ type: "file", size: 3 });
  m.publication.mockResolvedValue(Object.assign(m.release, { assertHeld: vi.fn(), signal: new AbortController().signal }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("AW2 · transfers, sharing, media, and sync", () => {
  it("S4B-P1-1: a deletion between transfer and publish wins; recovery rechecks before indexing", async () => {
    const transferManifest = { directEndpoint: directEndpointIdentity(server), phase: "dispatched", receiptVersion: 2 };
    const task = { id: "download", targetPath: "/root/docs", transferManifest, server }, ready = { state: "READY" as const, size: "3", resolvedFileName: "out" };
    m.recycle.mockRejectedValueOnce(new ConflictError("recycled")); db.downloadTask.updateMany.mockResolvedValue({ count: 1 });
    m.remote.mockResolvedValueOnce({ stdout: "NOT_RUNNING", exitCode: 0 });
    expect(await completeDirectDownload(task, ready, server)).toBe("failed");
    expect(m.publication).toHaveBeenCalledWith(node.id, "docs/out");
    expect(m.publication.mock.invocationCallOrder[0]).toBeLessThan(m.recycle.mock.invocationCallOrder[0]!);
    expect(m.remote.mock.calls[0]![0].command).not.toContain("mv -fT -- /proc/self/fd/8/body");
    expect(m.index).not.toHaveBeenCalled(); expect(m.release).toHaveBeenCalledOnce();
    m.remote.mockResolvedValue({ stdout: "PUBLISHED", exitCode: 0 });
    db.$queryRaw.mockResolvedValue([{ ...server, nodeId: node.id, basePath: node.basePath }]);
    expect(await completeDirectDownload({ ...task, id: "already-published" }, { ...ready, state: "COMPLETED" }, server)).toBe("completed");
    expect(m.index).toHaveBeenCalledWith(expect.objectContaining({ size: BigInt(3), preserveRecycled: true }), db);
  });

  it("S4B-P2-3: launch, cancellation, progress, and recovery address only owner-checked control files", async () => {
    const targetPath = "/root/docs", taskId = "control";
    const commands = [buildDirectDownloadCommand({ taskId, targetPath, basePath: "/root", physicalTargetDir: targetPath,
      url: "https://fixture.invalid/f", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } }),
      buildDirectDownloadStopCommand(taskId, targetPath, { cancel: true, fileName: "f" }), directLaunchProbeCommand(taskId), getDirectDownloadLogCommand(taskId), publishDirectDownloadCommand(taskId, targetPath, "f")];
    m.remote.mockResolvedValue({ stdout: "COMPLETED\n3", exitCode: 65 });
    expect(await probeDirectDownloadRemote({ taskId, targetPath, fileName: "f", url: "https://fixture.invalid/f", pid: 4, sshParams: server })).toEqual({ state: "UNVERIFIED" });
    for (const cmd of [...commands, m.remote.mock.lastCall![0].command as string]) {
      expect(cmd).toContain("/proc/self/fd/9"); expect(cmd).toContain("$(id -u):700");
      expect(new Set(cmd.match(/\/tmp\/app-dl-[\w.-]+/g))).toEqual(new Set(["/tmp/app-dl-control.start"]));
    }
  });

  it("S4B-P2-9: a readable download drive beyond 200 invisible destinations reaches the form", async () => {
    m.readable.mockResolvedValue(new Set([node.id]));
    db.server.findMany.mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => ({ id: `hidden${i}`, teamId: "team", storageNode: { ...node, id: "hidden" } })))
      .mockResolvedValueOnce([{ ...server, name: "visible", agentFileShares: [] }]);
    const page = await DownloadsPage();
    const client = page.props.children.find((c: ReactElement) => c.type === DownloadsClient);
    expect(client.props.servers.map((s: { id: string }) => s.id)).toEqual([server.id]);
    expect(db.server.findMany.mock.lastCall![0]).toMatchObject({ cursor: { id: "hidden199" }, skip: 1 });
  });
});
