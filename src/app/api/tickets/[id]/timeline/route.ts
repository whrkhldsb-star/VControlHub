import { NextResponse } from "next/server";
import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/tickets/[id]/timeline — unified ticket ↔ command timeline
 * GET  /api/tickets/[id]/timeline?candidates=server|command&q=… — what the ticket can be linked to
 * POST /api/tickets/[id]/timeline — link/unlink command or server
 *      { action: "link_command"|"unlink_command"|"link_server"|"unlink_server", commandRequestId?, serverId? }
 */
import { requestHistoryCursor } from "@/lib/ticket/history-page";
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError } from "@/lib/errors";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  getTicketTimeline,
  linkTicketCommand,
  linkTicketServer,
  listTicketLinkCandidates,
} from "@/lib/ticket/timeline";
import { jsonResponse } from "@/lib/http/json-response";

/** The pickers of the ticket page: servers or recent command requests of its customer, by name or pasted id. */
const candidateQuerySchema = z.object({
  candidates: z.enum(["server", "command"]),
  q: z.string().trim().max(200).optional(),
});

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("link_command"),
    commandRequestId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("unlink_command"),
  }),
  z.object({
    action: z.literal("link_server"),
    serverId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("unlink_server"),
  }),
]);

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ticket:read",
      optionalTokenPermissions: ["ticket:manage", "server:read", "command:read", "command:approve"],
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.load.ticket.timeline.bb19306b"),
    },
    async ({ session }) => {
      const { id } = await context.params;
      if (new URL(request.url).searchParams.has("candidates")) {
        const { candidates: kind, q } = parseSearchParams(request, candidateQuerySchema);
        // For whoever may change the links: the same permission as the POST below.
        if (!sessionHasPermission(session, "ticket:manage")) {
          throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: "ticket:manage" }), { permission: "ticket:manage" });
        }
        return jsonResponse({ candidates: await listTicketLinkCandidates({ ticketId: id, kind, q, session }) });
      }
      const cursor = requestHistoryCursor(request);
      const timeline = cursor ? await getTicketTimeline(id, session, cursor) : await getTicketTimeline(id, session);
      return NextResponse.json(timeline);
    },
  );
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ticket:manage",
      optionalTokenPermissions: ["server:read", "command:read"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: postSchema,
      errorMessage: apiCopy("apiCopy.failed.to.update.ticket.links.8dac3e02"),
    },
    async ({ session, body }) => {
      const { id } = await context.params;

      if (body.action === "link_command") {
        await linkTicketCommand({
          ticketId: id,
          commandRequestId: body.commandRequestId,
          actorId: session.userId,
          session: session,
        });
        await auditUserAction(session.userId, "ticket.link_command", {
          ticketId: id,
          commandRequestId: body.commandRequestId,
        }, undefined, session.currentTeamId);
      } else if (body.action === "unlink_command") {
        await linkTicketCommand({
          ticketId: id,
          commandRequestId: null,
          actorId: session.userId,
          session: session,
        });
        await auditUserAction(session.userId, "ticket.unlink_command", {
          ticketId: id,
        }, undefined, session.currentTeamId);
      } else if (body.action === "link_server") {
        await linkTicketServer({
          ticketId: id,
          serverId: body.serverId,
          actorId: session.userId,
          session: session,
        });
        await auditUserAction(session.userId, "ticket.link_server", {
          ticketId: id,
          serverId: body.serverId,
        }, undefined, session.currentTeamId);
      } else {
        await linkTicketServer({
          ticketId: id,
          serverId: null,
          actorId: session.userId,
          session: session,
        });
        await auditUserAction(session.userId, "ticket.unlink_server", {
          ticketId: id,
        }, undefined, session.currentTeamId);
      }

      const timeline = await getTicketTimeline(id, session);
      return NextResponse.json(timeline);
    },
  );
}
