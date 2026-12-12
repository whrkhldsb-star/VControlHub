import { imageStatisticsWhere } from "@/lib/image/statistics-scope";
import { prisma } from "@/lib/db";
import { appTimeZoneDateKey, shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import type { SessionPayload } from "@/lib/auth/session";

export async function imageStatistics(session: SessionPayload) {
  const where = imageStatisticsWhere(session);

  // Total count and size
  const [totalCount, totalSizeResult, albumBreakdown] = await Promise.all([
    prisma.imageUpload.count({ where }),
    prisma.imageUpload.aggregate({
      where,
      _sum: { sizeBytes: true },
    }),
    // Per-album breakdown
    prisma.imageUpload.groupBy({
      by: ["album"],
      where,
      _count: { id: true },
      _sum: { sizeBytes: true },
      orderBy: { _count: { id: "desc" } },
    }),
  ]);

  // Count the last seven application-time-zone days (as every other date in
  // the app) without loading/truncating image rows. Prisma predicates
  // preserve the same owner/team scope as the totals.
  const now = new Date();
  const dailyCounts = await Promise.all(Array.from({ length: 7 }, async (_, index) => {
    const start = shiftAppTimeZoneDay(now, index - 6);
    const end = shiftAppTimeZoneDay(now, index - 5);
    const count = await prisma.imageUpload.count({
      where: { ...where, createdAt: { gte: start, lt: end } },
    });
    return { date: appTimeZoneDateKey(start), count };
  }));
  const uploadTrend = dailyCounts.filter(({ count }) => count > 0);

  const totalSizeBytes = totalSizeResult._sum.sizeBytes || 0;

  // Format album breakdown
  const albums = albumBreakdown.map((album) => ({
    album: album.album || "Uncategorized",
    count: album._count.id,
    sizeBytes: album._sum.sizeBytes || 0,
  }));

  return {
    totalCount,
    totalSizeBytes,
    totalSizeMB: Math.round((totalSizeBytes / 1024 / 1024) * 100) / 100,
    albums,
    uploadTrend,
  };
}
