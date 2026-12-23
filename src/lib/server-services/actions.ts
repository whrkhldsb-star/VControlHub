/**
 * A change to a service is a command a person files: built here from the action and the name, filed through the one
 * path the command box uses, so the approval rules, the risk, the audit log, the task center and the notifications
 * see what they always see. A person who may file but not run commands files it for approval. A severe one (stopping
 * the service one logs in through) that would run at once is refused until the person confirms it; one that waits for
 * an approver is asked about there.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { isHighOrCriticalRisk } from "@/lib/command/risk-level";
import { previewCommandSubmission } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { buildServiceCommand } from "./commands";
import type { ServiceAction, ServiceActionFiled } from "./types";
import { restServiceWatch } from "./watch-store";

export async function fileServiceAction(
	session: SessionPayload,
	serverId: string,
	input: { action: ServiceAction; name: string; acknowledgeRisk?: boolean },
): Promise<ServiceActionFiled> {
	const server = await prisma.server.findFirst({
		where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] },
		select: { id: true, operatingSystem: true, osDialect: true, username: true },
	});
	if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
	const { command, title } = buildServiceCommand(server, input.action, input.name);
	const review = sessionHasPermission(session, "command:execute") ? {} : { approvalRequired: true };
	if (!input.acknowledgeRisk) {
		const { requiresApproval, denylisted, riskLevel, riskReasons } = await previewCommandSubmission({ command, serverIds: [server.id], ...review }, session);
		if (!requiresApproval && (denylisted || isHighOrCriticalRisk(riskLevel))) {
			throw new ConflictError(apiCopy("apiCopy.services.action.severe"), { requiresConfirmation: true, riskLevel, riskReasons });
		}
	}
	const filed = await submitPersonCommand(session, { title, command, serverIds: [server.id], ...review });
	// Whoever stops a marked service here means it: no alert until it runs again (a stop typed elsewhere is not known).
	if (input.action === "stop") await restServiceWatch(server.id, input.name, filed.id);
	return { commandId: filed.id, status: filed.status, requiresApproval: Boolean(filed.requiresApproval), riskLevel: String(filed.riskLevel ?? "") };
}
