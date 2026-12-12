import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";

// Prisma implements isNot with SQL NOT. Guard nullable comparisons explicitly
// so a missing creator, team or search field evaluates to false instead of NULL.
export function jobSearch(needle: string | null): Prisma.JobWhereInput {
  if (!needle || "job".includes(needle.toLowerCase())) return {};
  const match = { contains: needle, mode: "insensitive" as const };
  const optional = { ...match, not: null };
  return { OR: [
    { id: match }, { title: match }, { type: match }, { progress: optional }, { errorMessage: optional },
    { creator: { OR: [{ username: match }, { displayName: optional }] } },
  ] };
}

/**
 * Prefer the visible executor: its job:<id> deep link opens the event journal.
 * Scope the relation independently (a retry can have a different creator).
 * Unlinked details and details whose executor is outside the reader's query
 * keep their own ACLs. Apply this before both pagination and aggregation.
 */
export function detailVisibility(session: TeamSession, owner: Prisma.JobWhereInput, filter: Prisma.JobWhereInput = {}) {
  const conditions = [owner, filter];
  if (session.currentTeamId) conditions.push({ teamId: { not: null } });
  if (!sessionHasPermission(session, "team:manage")) conditions.push({ createdBy: { not: null } });
  const withoutExecutor = (type: string) => ({
    job: { isNot: { type, AND: conditions } },
  });
  return {
    download: withoutExecutor("download.execute"),
    backup: withoutExecutor("backup.create"),
  };
}
