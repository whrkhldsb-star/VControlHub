import { describe, expect, it, vi } from "vitest";
const { mockPrisma } = vi.hoisted(() => ({ mockPrisma: { announcement: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() } } }));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
const { listActiveAnnouncements, listUrgentAnnouncements, getActiveAnnouncement } = await import("./service");
describe("announcement service", () => {
  it("limits banners to active urgent titles and checks the window again for direct links", async () => {
    const now = new Date("2026-05-05T00:00:00Z");
    const active = { published: true, startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
    await listUrgentAnnouncements(now);
    expect(mockPrisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...active, level: "urgent" },
      select: { id: true, title: true, expiresAt: true },
    }));
    await getActiveAnnouncement("a", now);
    expect(mockPrisma.announcement.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { ...active, id: "a" } }));
  });
  it("lists only active announcements ordered pinned first", async () => {
    const now = new Date("2026-05-05T00:00:00Z");
    mockPrisma.announcement.findMany.mockResolvedValue([]);
    await listActiveAnnouncements(now);
    expect(mockPrisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { published: true, startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      orderBy: [{ pinned: "desc" }, { startsAt: "desc" }, { id: "desc" }],
      take: 50,
    }));
  });
});
