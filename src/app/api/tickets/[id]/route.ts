import { apiCopy } from "@/lib/i18n/api-copy";
import { projectTicket } from "@/lib/ticket/visible-links";
import { requestHistoryCursor } from "@/lib/ticket/history-page";
import { NextResponse } from "next/server";
import { z } from "zod";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { canViewTicket, getTicketById, updateTicketStatus, addTicketComment } from "@/lib/ticket/service";
import { normalizeTicketPriority, ticketPriorityInputSchema } from "@/lib/ticket/priority";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { auditUserAction } from "@/lib/audit/service";
export const dynamic = "force-dynamic";

/**
 * TR-037: declarative zod request validation. Replaces the previous
 * inline `await request.json()` + manual `if`/`set.has` checks. Failed
 * parses now flow through the unified TR-034 ValidationError envelope
 * (HTTP 400 + { code: "VALIDATION_FAILED", message, error }) instead of
 * each route inventing its own ad-hoc shapes.
 */
const TicketStatusSchema = z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);

const PatchBodySchema = z
  .object({
    status: TicketStatusSchema.optional(),
    // assigneeId may be set to null to unassign — keep nullable.
    assigneeId: z.string().nullable().optional(),
    // Same spellings and mapping as the collection route: NORMAL was refused here and MEDIUM was stored as sent,
    // which has no SLA escalation step and no label.
    priority: ticketPriorityInputSchema.optional(),
  })
  .strict();

const CommentBodySchema = z
  .object({
    body: z.string().trim().min(1, "Reply content is required").max(10_000),
  })
  .strict();

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(_request, { permission: "ticket:read", optionalTokenPermissions: ["ticket:manage", "server:read", "command:read", "command:approve"] }, async ({ session }) => {
    const { id } = await params;
    // Team-scoped load first (ticket:manage is not cross-tenant).
    const cursor = requestHistoryCursor(_request, true);
    const ticket = cursor ? await getTicketById(id, session, cursor) : await getTicketById(id, session);
    if (!ticket) throw new NotFoundError(apiCopy("apiCopy.ticket.not.found.795b9ff3"));
    if (
      !sessionHasPermission(session, "ticket:manage") &&
      ticket.createdBy !== session.userId && ticket.assigneeId !== session.userId
    ) {
      throw new ForbiddenError(apiCopy("apiCopy.missing.permission.8af29748"));
    }
    return NextResponse.json({ ticket, nextCursor: ticket.nextCursor });
  });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permission: "ticket:manage", optionalTokenPermissions: ["server:read", "command:read"], rateLimit: GENERAL_WRITE_LIMIT, bodySchema: PatchBodySchema },
    async ({ body, session }) => {
      const { id } = await params;
      const updates: { id: string; status?: string; assigneeId?: string | null; priority?: string; session?: typeof session } = {
        id,
        session,
      };
      if (body.status) updates.status = body.status;
      if (body.assigneeId !== undefined) updates.assigneeId = body.assigneeId;
      if (body.priority) updates.priority = normalizeTicketPriority(body.priority);
      const ticket = await updateTicketStatus(updates);
      await auditUserAction(session.userId, "ticket.update", { ticketId: id }, undefined, session.currentTeamId);
      return NextResponse.json({ ticket: await projectTicket(ticket, session) });
    },
  );
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permissions: ["ticket:create", "ticket:manage", "ticket:read"], optionalTokenPermissions: ["ticket:manage", "server:read", "command:read"], rateLimit: GENERAL_WRITE_LIMIT, bodySchema: CommentBodySchema },
    async ({ session, body }) => {
      const { id } = await params;
      if (
        !sessionHasPermission(session, "ticket:manage") && !(await canViewTicket(id, session.userId, session))
      ) {
        throw new ForbiddenError(apiCopy("apiCopy.missing.permission.8af29748"));
      }
      const comment = await addTicketComment({
        ticketId: id,
        authorId: session.userId,
        body: body.body,
        session,
      });
      await auditUserAction(session.userId, "ticket.comment", { ticketId: id }, undefined, session.currentTeamId);
      return NextResponse.json({ comment }, { status: 201 });
    },
  );
}
