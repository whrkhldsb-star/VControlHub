import { sessionHasPermission } from "@/lib/auth/authorization";
import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { z } from "zod";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import {
  createAnnouncement,
  deleteAnnouncement,
  listActiveAnnouncements,
  listAnnouncements,
  listUrgentAnnouncements,
  updateAnnouncement,
} from "@/lib/announcement/service";
import {
  createAnnouncementSchema,
  deleteAnnouncementQuerySchema,
  updateAnnouncementSchema,
} from "@/lib/announcement/schema";
import { auditUserAction } from "@/lib/auth/audit-log";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    tokenPermissions: tokenRoutePermissions["/api/announcements"],
  }, async ({ session }) => {
    const view = new URL(request.url).searchParams.get("view");
    if (view === "urgent") return jsonResponse({ announcements: await listUrgentAnnouncements(), now: Date.now() });
    if (view === "health") return jsonResponse({ announcements: await listActiveAnnouncements(new Date(), ["urgent", "warning"]) });
    const manage = sessionHasPermission(session, "announcement:manage");
    const { offset } = parseSearchParams(request, z.object({
      offset: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
    }));
    if (!manage && offset === undefined) return jsonResponse({ announcements: await listActiveAnnouncements() });
    const rows = manage ? await listAnnouncements(offset) : await listActiveAnnouncements(new Date(), undefined, offset);
    const pageSize = manage ? 200 : 50;
    return jsonResponse({ announcements: rows.slice(0, pageSize), hasMore: rows.length > pageSize });
  });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "announcement:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createAnnouncementSchema,
    },
    async ({ session, body }) => {
      const created = await createAnnouncement({
        title: body.title,
        body: body.content,
        level: body.type,
        pinned: body.pinned,
        published: body.published,
        createdBy: session.userId,
        startsAt: body.startsAt ? new Date(body.startsAt) : undefined,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      });
      await auditUserAction(session.userId, "announcement.create", { announcementId: created.id }, undefined, null);
      return jsonResponse({ announcement: created }, { status: 201 });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "announcement:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: updateAnnouncementSchema,
    },
    async ({ session, body }) => {
      const { id, content, type, expiresAt, startsAt, ...rest } = body;
      const result = await updateAnnouncement(id, {
        ...rest,
        body: content,
        level: type,
        startsAt: startsAt === undefined ? undefined : new Date(startsAt),
        expiresAt: expiresAt === undefined ? undefined : expiresAt === null ? null : new Date(expiresAt),
      });
      await auditUserAction(
        session.userId,
        "announcement.update",
        {
          announcementId: id,
          pinned: result.pinned,
          published: result.published,
          level: result.level,
        },
        undefined,
        null,
      );
      return jsonResponse({ announcement: result });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "announcement:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      querySchema: deleteAnnouncementQuerySchema,
    },
    async ({ query, session }) => {
      await deleteAnnouncement(query.id);
      await auditUserAction(session.userId, "announcement.delete", { announcementId: query.id }, undefined, null);
      return jsonResponse({ success: true });
    },
  );
}
