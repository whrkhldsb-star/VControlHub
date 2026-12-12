import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { canReadInternalStatus, type StatusSession } from "@/lib/uptime/access";

export { canReadInternalStatus };

export function canPreviewClosedBoard(session: StatusSession | null | undefined): boolean {
	return canReadInternalStatus(session) && isGlobalTeamManager(session);
}
