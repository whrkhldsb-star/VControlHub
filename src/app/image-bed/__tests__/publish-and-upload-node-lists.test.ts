import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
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
  index: vi.fn(), publication: vi.fn(), remote: vi.fn(), agent: vi.fn(), recycle: vi.fn(), get: vi.fn(), post: vi.fn(),
  readable: vi.fn(), after: vi.fn(), release: vi.fn(), addToast: vi.fn(),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { get: m.get, post: m.post } }));
vi.mock("@/components/toast-provider", async importOriginal => ({
  ...await importOriginal<typeof import("@/components/toast-provider")>(), useToast: () => ({ addToast: m.addToast }),
}));
import { useImageBedActions } from "@/app/image-bed/use-image-bed-actions";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };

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
  it("S4B-P2-7: publishing and uploading keep independent node lists and selections", async () => {
    m.get.mockImplementation(async url => ({ nodes: [{ id: url.endsWith("read") ? "read-only" : "writable", driver: "SFTP" }] }));
    const { result } = renderHookWithI18n(() => useImageBedActions({ t: key => key, search: "", page: 1, showAll: false, images: [], fetchImages: vi.fn() }));
    await act(async () => { await Promise.all([result.current.openPublishModal(), result.current.fetchStorageNodes(false)]); });
    expect(result.current.publishNodes.map(n => n.id)).toEqual(["read-only"]); expect(result.current.storageNodes.map(n => n.id)).toEqual(["writable"]);
    act(() => {
      result.current.setPublishForm({ storageNodeId: "read-only", relativePath: "existing/image.png", album: "public", filename: "image.png" });
      result.current.setUploadForm({ storageNodeId: "writable", relativePath: "incoming", album: "new" });
    });
    m.post.mockResolvedValueOnce({ image: { isPublic: false }, publicUrl: "/api/images/one/file", message: "existing" });
    await act(async () => { await result.current.handlePublishFromStorage(); });
    expect(m.addToast).toHaveBeenCalledWith("success", "imageBed.toast.reused · imageBed.toast.privateImage · /api/images/one/file");
    expect(result.current.showPublishModal).toBe(false);
    await act(async () => { await result.current.handleUpload([new File(["img"], "new.png", { type: "image/png" })]); });
    expect(m.post.mock.calls.find(([url]) => url === "/api/images/publish-from-storage")![1]).toMatchObject({ storageNodeId: "read-only", relativePath: "existing/image.png" });
    const body = m.post.mock.calls.find(([url]) => url === "/api/images/upload")![1] as FormData;
    expect([body.get("storageNodeId"), body.get("relativePath"), body.get("album")]).toEqual(["writable", "incoming", "new"]);
  });
});
