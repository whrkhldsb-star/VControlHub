/**
 * A change to a service is a command: built here from the action and the name, and filed through the one path its
 * filer has, so the approval rules, the risk, the audit log, the task center and the notifications see what they
 * always see. A person files it as the command box does; a person who may file but not run commands files it for
 * approval. A severe one (stopping the service one logs in through) that would run at once is refused until the
 * person confirms it; one that waits for an approver is asked about there. An outside agent files the same command
 * on its own command path, which never takes a confirmation in a person's name.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerToken } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { isHighOrCriticalRisk } from "@/lib/command/risk-level";
import { previewCommandSubmission } from "@/lib/command/preview";
import { prisma } from "@/lib/db";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { mayBePlatformNeed, mayBePlatformOwn } from "./availability";
import { buildServiceCommand, serviceSystemOf, type ServiceHost } from "./commands";
import { listServerServices } from "./read";
import type { ManagedService, ServiceAction, ServiceActionFiled } from "./types";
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

/**
 * Whoever stops a marked service here means it: no alert until it runs again (one stopped by hand on the server is not known).
 * One that waits for an approver has stopped nothing yet, so until it is approved the service is watched as before.
 */
async function afterFiled(serverId: string, change: ServiceChange, filed: { id: string; status: string }) {
  if (change.action === "stop") await restServiceWatch(serverId, change.name, { id: filed.id, waits: filed.status === "PENDING_APPROVAL" });
}

/** The server's list, or null where it cannot be read now. */
async function readList(session: SessionPayload, serverId: string): Promise<ManagedService[] | null> {
  try {
    return (await listServerServices(session, serverId)).services;
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

function refusePlatformOwn(service: ManagedService | undefined) {
  if (service?.platformOwn) throw new ValidationError(apiCopy("apiCopy.services.platform.own"));
}

export async function fileServiceAction(
  session: SessionPayload,
  serverId: string,
  input: ServiceChange & { acknowledgeRisk?: boolean },
): Promise<ServiceActionFiled> {
  if (verifiedBearerToken(session)) {
    const filed = await fileAgentServiceAction(session, serverId, input, ({ title, command, serverId, mustWait }) =>
      submitPersonCommand(session, { title, command, serverIds: [serverId], approvalRequired: mustWait }));
    return { commandId: filed.id, status: filed.status, requiresApproval: filed.requiresApproval, riskLevel: String(filed.riskLevel ?? "") };
  }
  const server = await changedServer(session, serverId);
  const { command, title } = buildServiceCommand(server, input.action, input.name);
  // The page offers nothing on the platform's own units; an installation may have named them with a prefix of its own.
  if (mayBePlatformOwn(input.name)) refusePlatformOwn((await readList(session, server.id))?.find((service) => service.name === input.name));
  const review = sessionHasPermission(session, "command:execute") ? {} : { approvalRequired: true };
  if (!input.acknowledgeRisk) {
    const { requiresApproval, denylisted, riskLevel, riskReasons } = await previewCommandSubmission({ command, serverIds: [server.id], ...review }, session);
    if (!requiresApproval && (denylisted || isHighOrCriticalRisk(riskLevel))) {
      throw new ConflictError(apiCopy("apiCopy.services.action.severe"), { requiresConfirmation: true, riskLevel, riskReasons });
    }
  }
  const filed = await submitPersonCommand(session, { title, command, serverIds: [server.id], ...review });
  await afterFiled(server.id, input, filed);
  return { commandId: filed.id, status: filed.status, requiresApproval: Boolean(filed.requiresApproval), riskLevel: String(filed.riskLevel ?? "") };
}

/**
 * What a person sees on the page before they press, looked up for an agent that only gives a name: whether the
 * platform itself runs as this service (refused), whether the platform on this host stands on it (stopping or
 * disabling it waits for a person), and the name the list has for it, which a stop rests the mark of (Windows takes a
 * name in any case; systemd also takes an alias, which is refused here with the way to the exact name). Only what can
 * take something down is looked up. A list that cannot be read leaves to a person what it would have told apart.
 */
async function lookUpForAgent(session: SessionPayload, server: ServiceHost & { id: string }, change: ServiceChange): Promise<{ name: string; mustWait: boolean }> {
  const takesDown = change.action === "stop" || change.action === "disable";
  if (!takesDown && !mayBePlatformOwn(change.name)) return { name: change.name, mustWait: false };
  const services = await readList(session, server.id);
  if (!services) return { name: change.name, mustWait: mayBePlatformOwn(change.name) || (takesDown && mayBePlatformNeed(change.name)) };
  const windows = serviceSystemOf(server) === "windows";
  const service = services.find(({ name }) => name === change.name)
    ?? (windows ? services.find(({ name }) => name.toLowerCase() === change.name.toLowerCase()) : undefined);
  if (!service) throw new NotFoundError(apiCopy("apiCopy.services.not.listed", { v0: change.name.slice(0, 80) }));
  refusePlatformOwn(service);
  return { name: service.name, mustWait: takesDown && service.platformNeeds === true };
}

/**
 * An outside agent's change: the page's command and title, filed by `file` (the agent's command path, with its budget,
 * audit entry and token policy); `mustWait` asks it to file the change for a person even in unattended mode.
 */
export async function fileAgentServiceAction<Filed extends { id: string; status: string; replayed?: boolean }>(
  session: SessionPayload,
  serverId: string,
  change: ServiceChange,
  file: (built: { serverId: string; command: string; title: string; mustWait: boolean }) => Promise<Filed>,
): Promise<Filed> {
  const server = await changedServer(session, serverId);
  // A name no command may carry is refused before anything is read.
  buildServiceCommand(server, change.action, change.name);
  const { name, mustWait } = await lookUpForAgent(session, server, change);
  const { command, title } = buildServiceCommand(server, change.action, name);
  const filed = await file({ serverId: server.id, command, title, mustWait });
  if (!filed.replayed) await afterFiled(server.id, { action: change.action, name }, filed);
  return filed;
}
