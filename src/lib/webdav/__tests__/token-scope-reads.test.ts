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
