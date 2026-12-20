/**
 * Who a ticket may be handed to: an account that can open it.
 *
 * A ticket could be given to an account of another customer, a disabled one, or one whose identity template has
 * no `ticket:read`. It then got no notice and a "not found" page. The picker and the write share the filter
 * below, so what is offered is exactly what is accepted.
 */
import type { Prisma } from "@prisma/client";

import { permissionHoldersWhere } from "@/lib/auth/permission-holders";
import { userDirectoryWhere, type TeamSession } from "@/lib/auth/team-scope";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";

/**
 * Accounts that can sign in and read a ticket of customer `teamId`: platform administrators, and that customer's
 * accounts whose identity template grants `ticket:read`. A ticket without a customer is shown to platform
 * administrators only, so only they can take it.
 */
export function ticketAssigneeWhere(teamId: string | null): Prisma.UserWhereInput {
  return { status: { not: "DISABLED" }, ...permissionHoldersWhere("ticket:read", teamId) };
}

/**
 * The assignable accounts this caller may choose. A customer account still sees its own directory only, so it
 * is neither shown nor allowed to pick a platform administrator. A writer without a session is held to the
 * ticket's rule alone.
 */
export function ticketAssigneeChoicesWhere(teamId: string | null, session?: TeamSession | null): Prisma.UserWhereInput {
  const assignable = ticketAssigneeWhere(teamId);
  return session ? { AND: [assignable, userDirectoryWhere(session)] } : assignable;
}

/** Refuse a new assignee the picker would not have offered. Call it in the transaction that sets the assignee. */
export async function assertTicketAssignee(
  tx: Prisma.TransactionClient,
  ticket: { teamId: string | null },
  assigneeId: string,
  session?: TeamSession | null,
) {
  const account = await tx.user.findFirst({
    where: { AND: [{ id: assigneeId }, ticketAssigneeChoicesWhere(ticket.teamId, session)] },
    select: { id: true },
  });
  if (!account) throw new ValidationError(apiCopy("apiCopy.ticket.assigneeCannotView"), { field: "assigneeId" });
}
