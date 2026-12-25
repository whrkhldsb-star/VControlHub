import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  backlog: vi.fn(),
  prisma: {
    itsmConnection: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(),
  },
}));
// The database is real when the integration run asks for it, a stand-in otherwise.
vi.mock("@/lib/db", async (load) => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" ? load() : { prisma: mocks.prisma });
vi.mock("@/lib/logging", async (load) => {
  const actual = await load<typeof import("@/lib/logging")>();
  return {
    ...actual,
    createLogger: (scope: string) => ({
      ...actual.createLogger(scope),
      warn: (message: string, ...rest: unknown[]) => { mocks.warn(scope, message, ...rest); },
    }),
  };
});

beforeEach(() => {
  mocks.warn.mockClear();
});

describe("FR2-P2-5: a storage root that lists as empty", () => {
  it("keeps the index while it has live entries, and says so in both languages", async () => {
    const { keptIndexOfEmptyRoot } = await import("@/lib/storage/sync-reconcile");
    const copy = await import("@/lib/i18n/dictionaries/storage-hardening-api");
    expect(copy.zh["backend.storage.syncEmptyRootKept"]).toContain("{count}");
    expect(copy.en["backend.storage.syncEmptyRootKept"]).toContain("{count}");

    const kept = keptIndexOfEmptyRoot({ storageNodeId: "node_1", driver: "LOCAL", directory: "", listed: 0, liveIndexed: 3 });
    expect(kept).toContain("3");
    expect(kept).not.toContain("backend.storage");
    expect(mocks.warn).toHaveBeenCalledWith("storage:sync", expect.stringContaining("index kept"), expect.objectContaining({ storageNodeId: "node_1", liveIndexed: 3 }));
  });

  it("lets every other listing be acted on", async () => {
    const { keptIndexOfEmptyRoot } = await import("@/lib/storage/sync-reconcile");
    const root = { storageNodeId: "node_1", driver: "SFTP", directory: "", listed: 0, liveIndexed: 3 };
    // A folder below the root that was emptied, a root with something in it, a root with nothing indexed.
    expect(keptIndexOfEmptyRoot({ ...root, directory: "photos" })).toBeNull();
    expect(keptIndexOfEmptyRoot({ ...root, listed: 1 })).toBeNull();
    expect(keptIndexOfEmptyRoot({ ...root, liveIndexed: 0 })).toBeNull();
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
