import type { Prisma } from "@prisma/client";
import type { RoleKey } from "@/lib/auth/rbac";
import { activeCustomerTeamWhere, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";

/** Only the cross-customer workspace needs a customer label on each ticket. */
export function ticketCustomerSelection(session?: TeamSession | null) {
  return session && seesAllCustomers(session) ? { select: { name: true } } as const : false;
}

/** The customer boundary of a ticket read or write. Internal callers without a session see every customer. */
export function ticketTeamFilter(session?: TeamSession | null): Record<string, unknown> {
  return session ? activeCustomerTeamWhere(session) : {};
}

export type TicketListInput =
  | {
      userId?: string;
      includeAll?: boolean;
      session?: { userId: string; roles: RoleKey[]; currentTeamId: string | null };
    }
  | string;

/** Which tickets the caller's list covers (participant and customer filters). */
export function ticketListWhere(input?: TicketListInput): Prisma.TicketWhereInput {
  const userId = typeof input === "string" ? input : input?.userId;
  const includeAll = typeof input === "object" ? input.includeAll === true : false;
  const session = typeof input === "object" ? input.session : undefined;
  // Combine participant + team filters with AND. Spreading/Object.assign would
  // overwrite one OR clause with the other when both are present.
  const clauses: Prisma.TicketWhereInput[] = [];
  if (!includeAll && userId) {
    clauses.push({ OR: [{ createdBy: userId }, { assigneeId: userId }] });
  }
  if (session) {
    const teamFilter = ticketTeamFilter(session);
    if (Object.keys(teamFilter).length > 0) clauses.push(teamFilter);
  }
  return clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { AND: clauses };
}
