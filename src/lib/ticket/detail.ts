import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { ticketAssigneeChoicesWhere } from "./assignee";
import { getTicketById } from "./service";
import { ticketCustomerName } from "./workspace-dto";

const ASSIGNEE_PAGE_SIZE = 200;

export async function getTicketDetail(id: string, session: TeamSession, query?: { q?: string; usersPage?: string }) {
  const canManage = sessionHasPermission(session, "ticket:manage");
  const search = typeof query?.q === "string" ? query.q.slice(0, 128) : "";
  const term = { contains: escapeLikeLiteral(search), mode: "insensitive" as const };
  const page = Math.max(1, Math.min(1_000_000, Number.parseInt(query?.usersPage ?? "", 10) || 1));

  const ticket = await getTicketById(id, session);
  const isParticipant = ticket?.creator?.id === session.userId || ticket?.assignee?.id === session.userId;
  if (!canManage && !isParticipant) return { kind: "denied" as const };
  if (!ticket) return { kind: "missing" as const };

  // Managers choose among the accounts that can open this ticket. The current assignee is on the ticket itself,
  // so it stays shown after that account has left this list.
  const users = canManage
    ? await prisma.user.findMany({
        where: { AND: [ticketAssigneeChoicesWhere(ticket.teamId, session), search ? { OR: [{ username: term }, { displayName: term }] } : {}] },
        select: { id: true, username: true, displayName: true },
        orderBy: [{ username: "asc" }, { id: "asc" }],
        take: ASSIGNEE_PAGE_SIZE + 1,
        skip: (page - 1) * ASSIGNEE_PAGE_SIZE,
      })
    : [];

  const initial = {
    ...ticket,
    customerName: ticketCustomerName(ticket),
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
    closedAt: ticket.closedAt?.toISOString() ?? null,
    slaDueAt: ticket.slaDueAt?.toISOString() ?? null,
    relatedServerId: ticket.relatedServerId ?? null,
    relatedCommandId: ticket.relatedCommandId ?? null,
    comments: ticket.comments.map((comment) => ({ ...comment, createdAt: comment.createdAt.toISOString() })),
  };
  return {
    kind: "ready" as const,
    props: {
      initial,
      canManage,
      users: users.slice(0, ASSIGNEE_PAGE_SIZE),
      userSearch: search,
      userPage: page,
      moreUsers: users.length > ASSIGNEE_PAGE_SIZE,
    },
  };
}
