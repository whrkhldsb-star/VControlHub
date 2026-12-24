import type { z } from "zod";
import { imageTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import type { SessionPayload } from "@/lib/auth/session";
import type { imageListQuerySchema } from "@/lib/image-bed/schema";

export async function listImages(
  session: SessionPayload,
  query: z.infer<typeof imageListQuerySchema>,
  canListAll: boolean,
) {
  const { album, q, page, limit, all: showAll } = query;

  const where: Record<string, unknown> = {};
  if (album) where.album = album;
  if (q) {
    // % and _ are wildcards inside contains; escaped, a search for "100%" finds "100%" and not every image.
    const contains = { contains: escapeLikeLiteral(q), mode: "insensitive" };
    where.OR = [{ filename: contains }, { relativePath: contains }, { album: contains }];
  }

  // Own images only unless showAll + elevated role.
  if (!showAll || !canListAll) {
    where.userId = session.userId;
  }
  Object.assign(where, imageTeamWhere(session));

  const result = await prisma.$transaction(async (tx) => {
    const total = await tx.imageUpload.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = Math.min(page, totalPages);
    const images = await tx.imageUpload.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (currentPage - 1) * limit,
      take: limit,
      include: {
        user: { select: { id: true, username: true, displayName: true } },
        storageNode: {
          select: {
            id: true,
            name: true,
            driver: true,
            server: { select: { name: true } },
          },
        },
      },
    });
    return { images, total, page: currentPage, totalPages };
  }, { isolationLevel: "RepeatableRead" });

  const imagesWithUrl = result.images.map((img) => ({
    ...img,
    publicUrl: `/api/images/${img.id}/file`,
  }));

  return {
    images: imagesWithUrl,
    total: result.total,
    page: result.page,
    limit,
    totalPages: result.totalPages,
  };
}
