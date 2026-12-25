import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";

export type StatusSession = TeamSession & { mustChangePassword?: boolean };

export function canReadInternalStatus(session: StatusSession | null | undefined): session is StatusSession {
  return Boolean(session && !session.mustChangePassword && sessionHasPermission(session, "server:read"));
}
