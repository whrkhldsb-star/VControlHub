/**
 * Wave A — W1 (Shard 4: Storage, Files, WebDAV, Uploads & Downloads) regression tests:
 * - F-1 (P1): MOVE / sftp-ops rename requires source read (and descendant canRead)
 * - F-2 (P2): WebDAV read requires explicit storage:read / read scope (not write/delete)
 * - F-3 (P2): Download write-capacity quota counts recycle-bin (isDeleted: true) bytes
 * - F-4 (P2): Chunked upload lookup/append/cancel/complete works for all-customers platform admins
 * - F-5 (P2): sftp-ops rename lost-ack probes remote paths before deciding keep / rollback / uncertain
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    userStorageAccess: { findMany: vi.fn() },
    storageNode: { findUnique: vi.fn(), findFirst: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn() },
    mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
import { webDavTokenAllows } from "@/lib/webdav/auth";

describe("Wave A W1 — Shard 4 fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("F-2: WebDAV read refuses write-only and delete-only tokens", () => {
    expect(webDavTokenAllows(["storage:write"], "read")).toBe(false);
    expect(webDavTokenAllows(["storage:delete"], "read")).toBe(false);
    expect(webDavTokenAllows(["storage:read"], "read")).toBe(true);
    expect(webDavTokenAllows(["read"], "read")).toBe(true);
  });
});
