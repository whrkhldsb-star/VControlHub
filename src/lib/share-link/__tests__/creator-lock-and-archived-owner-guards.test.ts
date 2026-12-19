// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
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
  index: vi.fn(), publication: vi.fn(), remote: vi.fn(), agent: vi.fn(), recycle: vi.fn(), csrf: vi.fn(),
  readable: vi.fn(), after: vi.fn(), release: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/authorization", async original => ({ ...await original<typeof import("@/lib/auth/authorization")>(), requirePermission: async () => m.actor }));
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/archive-access", async original => ({ ...await original<typeof import("@/lib/storage/archive-access")>(), assertNotRecycled: m.recycle }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));
import { SharePasswordGate } from "@/app/share/[token]/share-password-gate";
import { createShareLink, getShareAccessReport, listShareAccessLogs, listShareLinkPage } from "@/lib/share-link/service";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };
const src = "docs/Old.txt";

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
  it("S4B-P2-2: a membership exit after preflight prevents insertion under the creator lock", async () => {
    db.storageNode.findUnique.mockResolvedValue(node); db.user.findUnique.mockResolvedValue({ ...actor, id: actor.userId, roles: [{ role: { key: "operator" } }], teamMembership: null });
    db.$queryRaw.mockResolvedValue([{ id: actor.currentTeamId }]);
    await expect(createShareLink({ session: actor, storageNodeId: node.id, path: src })).rejects.toMatchObject({ status: 403 });
    const queries = db.$queryRaw.mock.calls.map(([sql]) => Array.from(sql as string[]).join("?").replace(/\s+/g, " "));
    expect(queries[0]).toMatch(/FROM teams.*deletedAt.*IS NULL FOR SHARE/);
    expect(queries[1]).toMatch(/FROM "User".*FOR SHARE/);
    expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(db.user.findUnique.mock.invocationCallOrder[0]!);
    expect(db.shareLink.create).not.toHaveBeenCalled();
  });

  it("S4B-P2-4: counts, catalogue, individual access logs and reports exclude archived owners", async () => {
    const admin = { ...actor, currentTeamId: null, roles: ["admin" as const], permissions: undefined };
    const active = { team: { isNot: { deletedAt: { not: null } } } };
    db.shareLink.count.mockResolvedValue(0); db.shareLink.findFirst.mockResolvedValue({ id: "s", createdBy: actor.userId });
    db.shareAccessLog.findMany.mockResolvedValue([]); db.shareAccessLog.groupBy.mockResolvedValue([]);
    await listShareLinkPage(admin); await listShareAccessLogs("s", admin); await getShareAccessReport({ session: admin });
    for (const fn of [db.shareLink.count, db.shareLink.findMany]) expect(fn.mock.calls[0]![0].where.AND).toContainEqual(active);
    expect(db.shareLink.findFirst.mock.lastCall![0].where).toMatchObject(active);
    for (const [query] of [...db.shareAccessLog.groupBy.mock.calls, ...db.shareAccessLog.findMany.mock.calls]) expect(query.where.shareLink).toEqual(active);
  });

  it("S4B-P2-5: password submission preserves both ends; whitespace-only creation is refused", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: "denied" }, { status: 403 })); vi.stubGlobal("fetch", fetch);
    renderWithI18n(createElement(SharePasswordGate, { token: "t", label: "Password", placeholder: "", failedLabel: "Error", submitLabel: "Send", failedStatusTemplate: "{status}" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: " padded " } }); fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert"); expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ password: " padded " });
    await expect(createShareLink({ session: actor, storageNodeId: node.id, path: src, password: " \t " })).rejects.toMatchObject({ status: 400 });
    expect(db.shareLink.create).not.toHaveBeenCalled();
  });
});
