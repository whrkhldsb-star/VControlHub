import type { ScheduledTask } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, serverTeamWhere } from "@/lib/auth/team-scope";
import {
  judgeUnattendedSchedule,
  HOSTED_ENDPOINT_SELECT,
  hostedEndpointChangedError,
  hostedEndpointFingerprint,
  hostedEndpointMatches,
  type ScheduleTarget,
} from "@/lib/command";
import { isHighOrCriticalRisk } from "@/lib/command/risk-level";
import { canReadCommandBody } from "@/lib/command/visibility";
import { commandTemplateScopeWhere } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { reviewedScheduleEndpoints } from "./dispatch-guard";
import { changesScheduleDefinition, type UpdateScheduledTaskInput } from "./schedule";
import type { SessionScope } from "./task-queries";

export function assertUnattendedAuthority(session: SessionScope) {
  if (!sessionHasPermission(session, "command:approve")) throw new ForbiddenError(t("backend.scheduled-task.disableApprovalRequiresApprover"));
  if (!sessionHasPermission(session, "command:execute")) throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
}

/**
 * What runs unattended is settled when it is saved, because from then on nobody is asked. The approval policy may
 * still hold the command; one that cannot be undone asks once, as it does when a person types it: the refusal says so
 * (`requiresConfirmation`) with the risk, and the same save with `acknowledgeRisk` goes through.
 */
export async function assertMayRunUnattended(
  session: SessionScope,
  what: { command: string; servers: readonly ScheduleTarget[]; teamId: string | null; acknowledgeRisk?: boolean },
  PolicyError = ValidationError,
) {
  const { allowed, riskLevel, riskReasons } = await judgeUnattendedSchedule(session, what.command, what.servers, what.teamId);
  if (!allowed) throw new PolicyError(t("backend.scheduled-task.unattendedHeldByPolicy"));
  if (isHighOrCriticalRisk(riskLevel) && !what.acknowledgeRisk) {
    throw new ConflictError(t("backend.scheduled-task.severeUnattended"), { requiresConfirmation: true, riskLevel, riskReasons });
  }
}

export function normalizeServerIds(serverIds: string[]) {
  return Array.from(new Set(serverIds.map((id) => id.trim()).filter(Boolean)));
}

/**
 * Prevent scheduling commands against servers outside the caller's team.
 * Server roots use strict scope: legacy teamId=null rows are quarantined.
 */
export async function assertScheduledTaskServersInScope(
  serverIds: string[],
  session: SessionScope,
  teamId: string | null,
  ScopeError = ValidationError,
  withPolicyFields = false,
): Promise<ScheduleTarget[]> {
  const ids = normalizeServerIds(serverIds);
  if (ids.length === 0) return [];
  const scope = serverTeamWhere(session, "connect");
  const servers = await prisma.server.findMany({
    where: { id: { in: ids }, teamId, AND: scope },
    select: withPolicyFields
      ? { id: true, operatingSystem: true, teamId: true, policyTags: true }
      : { id: true },
  });
  if (servers.length !== ids.length) {
    throw new ScopeError(
      apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
    );
  }
  return servers;
}

export async function assertTemplateInScope(id: string | null | undefined, teamId: string | null, session: SessionScope) {
  if (!id) return;
  const template = await prisma.commandTemplate.findFirst({
    where: { id, AND: [commandTemplateScopeWhere(session), { OR: [{ isBuiltin: true }, { teamId }] }] },
    select: { id: true, isBuiltin: true, createdById: true },
  });
  if (!template) throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
  if (template.createdById !== undefined && !canReadTemplateBody(template, session)) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
}

/** Whether an edit changes what an unattended task runs, or where: the command and its target servers. */
export function changesWhatRuns(
  existing: { command: string; serverIds: string[] },
  input: Pick<UpdateScheduledTaskInput, "command" | "serverIds">,
) {
  if (input.command !== undefined && input.command !== existing.command) return true;
  if (input.serverIds === undefined) return false;
  const next = normalizeServerIds(input.serverIds).sort();
  const current = [...existing.serverIds].sort();
  return next.length !== current.length || next.some((serverId, index) => serverId !== current[index]);
}

export async function assertScheduledTaskEditAllowed(
  existing: ScheduledTask,
  input: UpdateScheduledTaskInput,
  session: SessionScope,
) {
  // A non-owner without command:approve must not take over createdById by changing
  // serverIds/approvalRequired alone while leaving the original owner's redacted command body intact.
  const isOwnerOrApprover = canReadCommandBody(
    session.userId,
    existing.createdById,
    sessionHasPermission(session, "command:approve"),
  );
  if (changesWhatRuns(existing, input) && !isOwnerOrApprover && input.command === undefined) {
    throw new ForbiddenError(t("backend.scheduled-task.editUnattendedRequiresApprover"));
  }
  // An unattended task (approvalRequired=false) runs, as its creator and with nobody approving each run, what an
  // approver signed off on. Changing the command or its targets is that same decision, so it takes the same
  // permission: creating one and switching approval off already do. Without this a member who may only create
  // requests could rewrite the command of a task an approver set up and have it run unreviewed.
  if (!existing.approvalRequired && changesWhatRuns(existing, input) && !sessionHasPermission(session, "command:approve")) {
    throw new ForbiddenError(t("backend.scheduled-task.editUnattendedRequiresApprover"));
  }
  if (input.approvalRequired === false && existing.approvalRequired && !sessionHasPermission(session, "command:approve")) {
    throw new ForbiddenError(t("backend.scheduled-task.disableApprovalRequiresApprover"));
  }
  // Resuming, pausing or rescheduling an unattended task decides when it runs unreviewed: the toggle and delete
  // paths already require command:execute for that, and this path must not be the way around them.
  const changesSchedule = changesScheduleDefinition(existing, input) || (input.status !== undefined && input.status !== existing.status);
  if (!existing.approvalRequired && changesSchedule && !sessionHasPermission(session, "command:execute")) {
    throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
  }
  const teamId = input.teamId === undefined ? existing.teamId : input.teamId;
  if (input.teamId !== undefined || input.templateId !== undefined) {
    await assertTemplateInScope(input.templateId === undefined ? existing.templateId : input.templateId, teamId, session);
  }
  const effectiveApprovalRequired = input.approvalRequired ?? existing.approvalRequired;
  if (!effectiveApprovalRequired && (existing.approvalRequired || changesWhatRuns(existing, input) || input.teamId !== undefined || input.expectedOperatingSystem !== undefined)) assertUnattendedAuthority(session);
  const needsUnattendedPolicyCheck = !effectiveApprovalRequired && (existing.approvalRequired || changesWhatRuns(existing, input));
  let scopedServers: ScheduleTarget[] | null = null;
  if (!effectiveApprovalRequired && (changesSchedule || existing.approvalRequired)) {
    scopedServers = await assertScheduledTaskServersInScope(input.serverIds ?? existing.serverIds, session, teamId, ForbiddenError, needsUnattendedPolicyCheck);
  } else if (input.serverIds !== undefined || input.teamId !== undefined) {
    scopedServers = await assertScheduledTaskServersInScope(input.serverIds ?? existing.serverIds, session, teamId, ValidationError, needsUnattendedPolicyCheck);
  } else if (input.command !== undefined && input.command !== existing.command) {
    scopedServers = await assertScheduledTaskServersInScope(existing.serverIds, session, teamId, ValidationError, needsUnattendedPolicyCheck);
  }
  if (needsUnattendedPolicyCheck) {
    const servers = scopedServers ?? await assertScheduledTaskServersInScope(input.serverIds ?? existing.serverIds, session, teamId, ForbiddenError, true);
    await assertMayRunUnattended(session, { command: input.command ?? existing.command, servers, teamId, acknowledgeRisk: input.acknowledgeRisk }, ForbiddenError);
  }
  if (input.teamId !== undefined && !isGlobalTeamManager(session) && input.teamId !== session.currentTeamId) {
    throw new ValidationError(t("backend.scheduled-task.teamChangeRequiresManager"));
  }
}

/**
 * One fingerprint per ordered target, from the rows as they are now: what a later dispatch compares the servers
 * against (lockScheduledEndpoints). Only enabled servers of the task's customer can be frozen, and each must be the
 * operating system the task was written for.
 */
export async function freezeScheduledEndpoints(serverIds: string[], teamId: string | null, expectedOperatingSystem: string | null | undefined): Promise<string[]> {
  const rows = await prisma.server.findMany({
    where: { id: { in: serverIds }, teamId, enabled: true },
    select: HOSTED_ENDPOINT_SELECT,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const expectedOs = expectedOperatingSystem?.trim().toUpperCase() || null;
  return serverIds.map((id) => {
    const row = byId.get(id);
    if (!row) throw new ValidationError(t("backend.command.targetsDisabled"));
    const os = (row.operatingSystem || "LINUX").toUpperCase();
    if (expectedOs && os !== expectedOs) {
      throw new ValidationError(t("backend.scheduled-task.osDriftDetected", { serverId: row.id, os, expectedOs }));
    }
    return hostedEndpointFingerprint(row);
  });
}

/**
 * Verify target servers still match `expectedOperatingSystem` (and Agent mode
 * for Windows tasks) before dispatching automatic or manual runs.
 */
export async function assertScheduledTaskOperatingSystem(task: {
  serverIds: string[];
  teamId: string | null;
  expectedOperatingSystem?: string | null;
  expectedEndpointFingerprints?: unknown;
  source?: string;
  approvalRequired?: boolean;
}): Promise<void> {
  const reviewed = reviewedScheduleEndpoints(task);
  if (task.serverIds.length === 0) return;
  const expectedOs = task.expectedOperatingSystem?.trim().toUpperCase() || null;
  const servers = await prisma.server.findMany({
    where: { id: { in: task.serverIds }, teamId: task.teamId, ...(reviewed && { enabled: true }) },
    select: HOSTED_ENDPOINT_SELECT,
  });
  if (reviewed) {
    const byId = new Map(servers.map(server => [server.id, server]));
    if (!task.serverIds.every((id, i) => byId.has(id) && hostedEndpointMatches(reviewed[i]!, byId.get(id)!))) throw hostedEndpointChangedError();
  }
  if (servers.length !== new Set(task.serverIds).size) {
    throw new BusinessError(
      expectedOs ? t("backend.scheduled-task.osTargetUnavailable", { expectedOs }) : apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
    );
  }
  const seenOs = new Set<string>();
  for (const server of servers) {
    const os = (server.operatingSystem || "LINUX").toUpperCase();
    seenOs.add(os);
    if (expectedOs && os !== expectedOs) {
      throw new BusinessError(
        t("backend.scheduled-task.osDriftDetected", { serverId: server.id, os, expectedOs }),
      );
    }
    if (os === "WINDOWS" && server.managementMode !== "AGENT") {
      throw new BusinessError(
        t("backend.scheduled-task.windowsRequiresAgent", { serverId: server.id }),
      );
    }
  }
  if (!expectedOs && seenOs.size > 1) {
    throw new BusinessError(t("backend.ai.automationMixedOs"));
  }
}
