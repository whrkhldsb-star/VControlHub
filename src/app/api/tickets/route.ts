import { projectTicket } from "@/lib/ticket/visible-links";
import { z } from "zod";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { auditUserAction } from "@/lib/auth/audit-log";
import { createTicket, listTickets, updateTicketStatus } from "@/lib/ticket/service";
import { listTicketsAdvanced, getTicketKanban } from "@/lib/ticket/sla";
import { parseTicketFilters } from "@/lib/ticket/filters";
import { listTicketBoard, listTicketPage } from "@/lib/ticket/query";
import { toWorkspaceBoard, toWorkspaceTicket } from "@/lib/ticket/workspace-dto";
import { normalizeTicketPriority, ticketPriorityInputSchema } from "@/lib/ticket/priority";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

const ticketCreateSchema = z.object({
  subject: z.string().min(1).max(256).optional(),
  title: z.string().min(1).max(256).optional(),
  description: z.string().min(1).max(20_000),
  priority: ticketPriorityInputSchema.optional(),
  category: z.string().max(64).optional(),
  // compat(remove by 2027-06-30): `serverId`, the name API clients of earlier releases sent for
  // `relatedServerId`, is still accepted for it.
  serverId: z.string().max(128).optional(),
  relatedServerId: z.string().max(128).optional(),
  relatedCommandId: z.string().max(128).optional(),
}).refine((data) => Boolean(data.subject || data.title), {
  message: "Ticket title is required",
  path: ["subject"],
});

// Comments: POST /api/tickets/[id] only (collection comment branch removed — dual auth/schema drift).
const ticketPostSchema = ticketCreateSchema;

const ticketPatchSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["open", "in_progress", "resolved", "closed", "OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]),
  // null clears assignee — align with detail route PatchBodySchema.
  assigneeId: z.string().nullable().optional(),
  // One list of spellings for every ticket route: this one had its own, without "urgent".
  priority: ticketPriorityInputSchema.optional(),
});

function normalizeStatus(status: string) {
  return status.toUpperCase();
}
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "ticket:read", optionalTokenPermissions: ["ticket:manage", "server:read", "command:read", "command:approve"], rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
    const url = new URL(request.url);
    const view = url.searchParams.get("view");
    const workspaceQuery = parseTicketFilters((key) => url.searchParams.get(key));

    // The workspace: filtered in the query, one page (or one board) at a time,
    // with the total each belongs to.
    const listScope = {
      userId: session.userId,
      includeAll: Boolean(sessionHasPermission(session, "ticket:manage")),
      session,
    };
    if (view === "board") {
      const size = Number(url.searchParams.get("perColumn"));
      return jsonResponse({ columns: toWorkspaceBoard(await listTicketBoard({ ...listScope, query: workspaceQuery,
        perColumn: Number.isSafeInteger(size) && size > 0 ? size : undefined })) });
    }
    if (url.searchParams.has("page")) {
      const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
      const pageSize = Number.parseInt(url.searchParams.get("pageSize") ?? "", 10);
      const result = await listTicketPage({
        ...listScope,
        query: workspaceQuery,
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : undefined,
      });
      return jsonResponse({ ...result, tickets: result.tickets.map(toWorkspaceTicket) });
    }

    // compat(remove by 2027-06-30): the three reads below are the list of earlier releases, which API clients may still
    // ask for; the workspace reads only `view=board` and `page=` above. The kanban view:
    if (view === "kanban") {
      const columns = await getTicketKanban({ session });
      return jsonResponse({ columns });
    }

    // A filtered list of at most 200, without pages.
    if (Object.values(workspaceQuery).some(Boolean)) {
      const tickets = await listTicketsAdvanced({ session, ...workspaceQuery });
      return jsonResponse({ tickets });
    }

    // The open tickets the caller may see and the 200 changed last, without pages.
    return jsonResponse({
      tickets: await listTickets({
        userId: session.userId,
        includeAll: Boolean(sessionHasPermission(session, "ticket:manage")),
        session,
      }),
    });
  });
}

export async function POST(request: Request) {
  return withApiRoute(request, { permission: "ticket:create", optionalTokenPermissions: ["ticket:manage", "server:read", "command:read"], rateLimit: GENERAL_WRITE_LIMIT, bodySchema: ticketPostSchema }, async ({ session, body }) => {
    const ticket = await createTicket({
      title: body.subject ?? body.title ?? "",
      description: body.description,
      priority: normalizeTicketPriority(body.priority),
      category: body.category,
      createdBy: session.userId,
      // Prefer explicit relatedServerId; fall back to serverId alias so clients are not silently dropped.
      relatedServerId: body.relatedServerId ?? body.serverId,
      relatedCommandId: body.relatedCommandId,
      session,
    });
    await auditUserAction(session.userId, "ticket.create", { ticketId: ticket.id, title: ticket.title }, undefined, session.currentTeamId);
    return jsonResponse({ ticket: await projectTicket(ticket, session) }, { status: 201 });
  });
}

// compat(remove by 2027-06-30): the collection's PATCH of earlier releases; PATCH /api/tickets/[id] makes the same change.
export async function PATCH(request: Request) {
  return withApiRoute(request, { permission: "ticket:manage", optionalTokenPermissions: ["server:read", "command:read"], rateLimit: GENERAL_WRITE_LIMIT, bodySchema: ticketPatchSchema }, async ({ session, body }) => {
    const ticket = await updateTicketStatus({
      id: body.id,
      status: normalizeStatus(body.status),
      assigneeId: body.assigneeId,
      priority: normalizeTicketPriority(body.priority),
      session,
    });
    await auditUserAction(session.userId, "ticket.update", { ticketId: body.id, status: body.status }, undefined, session.currentTeamId);
    return jsonResponse({ ticket: await projectTicket(ticket, session) });
  });
}
