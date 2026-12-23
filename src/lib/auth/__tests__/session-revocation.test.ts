import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ deleteMany: vi.fn(), executeRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { revokedSession: { deleteMany: mocks.deleteMany }, $executeRaw: mocks.executeRaw } }));

const { pruneExpiredRevokedSessions, REVOCATION_PRUNE_GRACE_MS } = await import("../session-revocation");

describe("pruneExpiredRevokedSessions", () => {
  beforeEach(() => {
    mocks.deleteMany.mockReset();
    mocks.deleteMany.mockResolvedValue({ count: 3 });
    mocks.executeRaw.mockReset();
    mocks.executeRaw.mockResolvedValue(2);
  });

  it("deletes only revocations and device rows whose cookie expired more than the grace period ago", async () => {
    const now = new Date("2026-11-27T12:00:00.000Z");
    await expect(pruneExpiredRevokedSessions(now)).resolves.toEqual({ count: 3, devices: 2 });
    expect(REVOCATION_PRUNE_GRACE_MS).toBe(60 * 60_000);
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: new Date("2026-11-27T11:00:00.000Z") } },
    });
    const [strings, cutoff] = mocks.executeRaw.mock.calls[0] as [TemplateStringsArray, Date];
    expect(strings.join("?")).toMatch(/DELETE FROM user_sessions[\s\S]*"expiresAt" < \?[\s\S]*NOT EXISTS/);
    expect(cutoff).toEqual(new Date("2026-11-27T11:00:00.000Z"));
  });

  it("defaults to the current time", async () => {
    const before = Date.now();
    await pruneExpiredRevokedSessions();
    const cutoff = (mocks.deleteMany.mock.calls[0]?.[0] as { where: { expiresAt: { lt: Date } } }).where.expiresAt.lt.getTime();
    expect(cutoff).toBeGreaterThanOrEqual(before - REVOCATION_PRUNE_GRACE_MS);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - REVOCATION_PRUNE_GRACE_MS);
  });
});
