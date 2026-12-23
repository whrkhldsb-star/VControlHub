/**
 * A change to a service is a command: built here from the action and the name, and filed through the one path its
 * filer has, so the approval rules, the risk, the audit log, the task center and the notifications see what they
 * always see. A person files it as the command box does; a person who may file but not run commands files it for
 * approval. A severe one (stopping the service one logs in through) that would run at once is refused until the
 * person confirms it; one that waits for an approver is asked about there. An outside agent files the same command
 * on its own command path, which never takes a confirmation in a person's name.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { isHighOrCriticalRisk } from "@/lib/command/risk-level";
import { previewCommandSubmission } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { mayBePlatformNeed } from "./availability";
import { buildServiceCommand, serviceSystemOf, type ServiceHost } from "./commands";
import { listServerServices } from "./read";
import type { ServiceAction, ServiceActionFiled } from "./types";
import { restServiceWatch } from "./watch-store";

type ServiceChange = { action: ServiceAction; name: string };

async function changedServer(session: SessionPayload, serverId: string): Promise<ServiceHost & { id: string }> {
	const server = await prisma.server.findFirst({
		where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] },
		select: { id: true, operatingSystem: true, osDialect: true, username: true },
	});
	if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
	return server;
}

/** Whoever stops a marked service here means it: no alert until it runs again (a stop typed elsewhere is not known). */
async function afterFiled(serverId: string, change: ServiceChange, commandId: string) {
	if (change.action === "stop") await restServiceWatch(serverId, change.name, commandId);
}

export async function fileServiceAction(
	session: SessionPayload,
	serverId: string,
	input: ServiceChange & { acknowledgeRisk?: boolean },
): Promise<ServiceActionFiled> {
	const server = await changedServer(session, serverId);
	const { command, title } = buildServiceCommand(server, input.action, input.name);
	const review = sessionHasPermission(session, "command:execute") ? {} : { approvalRequired: true };
	if (!input.acknowledgeRisk) {
		const { requiresApproval, denylisted, riskLevel, riskReasons } = await previewCommandSubmission({ command, serverIds: [server.id], ...review }, session);
		if (!requiresApproval && (denylisted || isHighOrCriticalRisk(riskLevel))) {
			throw new ConflictError(apiCopy("apiCopy.services.action.severe"), { requiresConfirmation: true, riskLevel, riskReasons });
		}
	}
	const filed = await submitPersonCommand(session, { title, command, serverIds: [server.id], ...review });
	await afterFiled(server.id, input, filed.id);
	return { commandId: filed.id, status: filed.status, requiresApproval: Boolean(filed.requiresApproval), riskLevel: String(filed.riskLevel ?? "") };
}

/**
 * Stopping or disabling what the platform stands on, on the host it runs on: the page asks its person first, so an
 * agent's change waits for a person. Only the list tells that host apart; a list that cannot be read leaves it to a
 * person as well.
 */
async function takesPlatformDown(session: SessionPayload, server: ServiceHost & { id: string }, change: ServiceChange): Promise<boolean> {
	if ((change.action !== "stop" && change.action !== "disable") || serviceSystemOf(server) !== "systemd" || !mayBePlatformNeed(change.name)) return false;
	try {
		const { services } = await listServerServices(session, server.id);
		return services.some((service) => service.name === change.name && service.platformNeeds === true);
	} catch (error) {
		if (error instanceof AppError) return true;
		throw error;
	}
}

/**
 * An outside agent's change: the page's command and title, filed by `file` (the agent's command path, with its budget,
 * audit entry and "high or critical risk waits for a person"); `mustWait` asks it to file the change for a person.
 */
export async function fileAgentServiceAction<Filed extends { id: string }>(
	session: SessionPayload,
	serverId: string,
	change: ServiceChange,
	file: (built: { serverId: string; command: string; title: string; mustWait: boolean }) => Promise<Filed>,
): Promise<Filed> {
	const server = await changedServer(session, serverId);
	const { command, title } = buildServiceCommand(server, change.action, change.name);
	const filed = await file({ serverId: server.id, command, title, mustWait: await takesPlatformDown(session, server, change) });
	await afterFiled(server.id, change, filed.id);
	return filed;
}
