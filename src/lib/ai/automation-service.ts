import { utils } from "ssh2";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import { z } from "zod";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { seesAllCustomers, serverTeamWhere } from "@/lib/auth/team-scope";
import { createCommandRequest } from "@/lib/command/service";
import { commandRequestTitle } from "@/lib/command/schema";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { decideCommandApproval, resolveEffectivePolicyForOrigin } from "@/lib/command/approval-policy";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import {
  commandTemplateScopeWhere,
  extractTemplateVariables,
  renderCommand,
} from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { APP_TIME_ZONE, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { BusinessError, ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serviceT } from "@/lib/i18n/service-locale";
import { createScheduledTask } from "@/lib/scheduled-task/service";

import { assertFrozenHostedEndpoints, frozenEndpointFingerprints, TARGET_ENDPOINTS_PARAM } from "./hosted-endpoint";
import { HOSTED_ENDPOINT_SELECT, hostedEndpointFingerprint, hostedEndpointMatches, refusalOnServers, type HostedEndpointRow } from "@/lib/command";
import { HostedNonDisclosingError, HostedServerDisclosureError, markNonDisclosingError, type HostedActionSession } from "./hosted-helpers";

const automationProposalSchema = z.object({
  name: z.string().trim().min(1).max(200),
  plan: z.string().trim().min(1).max(10_000),
  // The limit of the command request each run files (createCommandSchema). Up to 2,000 characters were accepted
  // here, and a plan with a longer reason failed when it was confirmed, or at every run of the task it created.
  reason: z.string().trim().min(1).max(500),
  executionMode: z.enum(["now", "once", "daily"]),
  targetScope: z.enum(["all", "selected"]),
  serverIds: z.array(z.string().trim().min(1)).max(500).optional(),
  templateId: z.string().trim().min(1).nullable().optional(),
  templateName: z.string().trim().min(1).nullable().optional(),
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  command: z.string().trim().min(1).max(10_000).optional(),
  verificationCommand: z.string().trim().max(10_000).nullable().optional(),
  rollbackCommand: z.string().trim().max(10_000).nullable().optional(),
  runAt: z.string().trim().optional(),
  dailyTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  approvalMode: z.enum(["approve_once", "every_run"]),
});


function unique(values: string[]) {
  return [...new Set(values)];
}

/** A run time written without a UTC offset ("2026-12-01T03:00", or with a space). */
const WALL_CLOCK_RUN_AT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

/**
 * The instant a one-time run is meant for. A time without an offset is a
 * wall-clock time in the application time zone, as dailyTime is: `new Date()`
 * read it in the zone of the process, so on a UTC host a run planned for
 * 03:00 Shanghai time was scheduled for 11:00.
 */
function resolveAutomationRunAt(value: string): Date | null {
  const text = value.trim();
  try {
    const at = WALL_CLOCK_RUN_AT.test(text) ? zonedDateTimeToDate(text.replace(" ", "T")) : new Date(text);
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

function validateBuiltinVariables(
  template: { isBuiltin?: boolean; name: string; variables: string[] } | null,
  variables: Record<string, string>,
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  if (!template?.isBuiltin) return;
  for (const [name, value] of Object.entries(variables)) {
    if (["days", "count", "port"].includes(name) && (!/^\d{1,6}$/.test(value) || (name === "port" && !isValidTcpPort(Number(value))))) {
      throw markNonDisclosingError(new ValidationError(t("backend.ai.automationVariableNumeric", { name })));
    }
    if (["service", "container"].includes(name) && !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(value)) {
      throw markNonDisclosingError(new ValidationError(t("backend.ai.automationVariableUnsupported", { name })));
    }
    if (name === "project_dir" && (!/^\/[A-Za-z0-9_./-]+$/.test(value) || value.split("/").includes(".."))) {
      throw markNonDisclosingError(new ValidationError(t("backend.ai.automationProjectDirSafe")));
    }
  }
  if (variables.public_key !== undefined) {
    const key = variables.public_key ?? "";
    if (!/^(ssh-(rsa|ed25519)|ecdsa-sha2-nistp\d+|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]+(?: [^\r\n]+)?$/.test(key) || /[\r\n]/.test(key) || utils.parseKey(key) instanceof Error) {
      throw markNonDisclosingError(new ValidationError(t("backend.ai.automationPublicKeyValid")));
    }
  }
}

function validateAutomationProposal(raw: Record<string, unknown>, actor: HostedActionSession, t: Awaited<ReturnType<typeof serviceT>>) {
  const parsedRaw = automationProposalSchema.safeParse(raw);
  if (!parsedRaw.success) throw markNonDisclosingError(parsedRaw.error);
  const input = parsedRaw.data;
  if (input.targetScope === "selected" && !input.serverIds?.length) throw markNonDisclosingError(new ValidationError(t("backend.ai.automationSelectedScopeRequiresTargets")));
  if (!input.templateId && !input.templateName && !input.command) throw markNonDisclosingError(new ValidationError(t("backend.ai.automationTemplateOrCommandRequired")));
  if (input.executionMode === "once" && !input.runAt) throw markNonDisclosingError(new ValidationError(t("backend.ai.automationRunAtRequired")));
  if (input.executionMode === "daily" && !input.dailyTime) throw markNonDisclosingError(new ValidationError(t("backend.ai.automationDailyTimeRequired")));
  if (!sessionHasPermission(actor, "command:create")) {
    throw markNonDisclosingError(new ForbiddenError(t("backend.ai.missingPermissionCommandCreate")));
  }
  if (!sessionHasPermission(actor, "server:ssh")) {
    throw markNonDisclosingError(new ForbiddenError(t("backend.ai.missingPermissionServerSsh")));
  }
  if (input.approvalMode === "approve_once" &&
      (!sessionHasPermission(actor, "command:approve") || !sessionHasPermission(actor, "command:execute"))) {
    throw markNonDisclosingError(new ForbiddenError(t("backend.ai.automationUnattendedRequiresApprove")));
  }
  return input;
}

export async function materializeAutomationProposal(
  raw: Record<string, unknown>,
  actor: HostedActionSession,
  confirmedTeamId?: string | null,
) {
  const t = await serviceT();
  const input = validateAutomationProposal(raw, actor, t);
  const session = { ...actor, currentTeamId: actor.currentTeamId ?? null };

  // Fixed here, as an absolute instant, so the plan that is confirmed and the task that is created agree.
  let runAt: string | undefined;
  if (input.executionMode === "once") {
    const at = resolveAutomationRunAt(input.runAt ?? "");
    if (!at) throw markNonDisclosingError(new ValidationError(t("backend.scheduled-task.futureOnce")));
    // A time already past is usually a date worked out from the wrong "today": the answer says what the run time
    // was read as and what time it is now, in the zone schedules run in, so the model can correct it.
    if (at.getTime() <= Date.now()) {
      throw markNonDisclosingError(new ValidationError(t("apiAiChat.automationRunAtPast", {
        runAt: at.toISOString(), now: new Date().toISOString(), zone: APP_TIME_ZONE,
      })));
    }
    runAt = at.toISOString();
  }

  const templateId = input.templateId ?? undefined;
  const templateName = input.templateName ?? undefined;
  const template = templateId || templateName
    ? await prisma.commandTemplate.findFirst({
        where: {
          AND: [commandTemplateScopeWhere(session), { OR: [{ isBuiltin: true }, { team: { deletedAt: null } }] }],
          ...(templateId
            ? { id: templateId }
            : { name: { equals: templateName!, mode: "insensitive" } }),
        },
      })
    : null;
  // Another author's template body is theirs (and approvers'): it is never rendered into a proposal, a card or a
  // command request for anyone else — it answers as a template that does not exist, revealing nothing of it. (The
  // author is always loaded here; the guard matches the deployment and schedule services' use of the same rule.)
  if ((templateId || templateName) && (!template || !canReadTemplateBody(template, actor))) {
    throw new HostedNonDisclosingError(t("backend.ai.automationTemplateNotFound"));
  }

  const variables = Object.fromEntries(
    Object.entries(input.variables ?? {}).map(([key, value]) => [key, String(value)]),
  );
  const templateCommand = template?.command ?? input.command!;
  const requiredVariables = extractTemplateVariables(templateCommand, confirmedTeamId === undefined ? template?.rollbackCommand : input.rollbackCommand);
  const missingVariables = requiredVariables.filter((name) => variables[name] === undefined);
  if (missingVariables.length) {
    throw markNonDisclosingError(new ValidationError(t("backend.ai.automationMissingVariables", {
      variables: missingVariables.join(", "),
    })));
  }
  validateBuiltinVariables(template, variables, t);
  const command = renderCommand(templateCommand, variables);
  // A missing rollback on the reviewed card stays missing if the template later gains one.
  const rollbackCommand = input.rollbackCommand ?? (confirmedTeamId === undefined && template?.rollbackCommand
    ? renderCommand(template.rollbackCommand, variables) : null);
  if (/\{\{\w+\}\}/.test(command) || (rollbackCommand && /\{\{\w+\}\}/.test(rollbackCommand))) {
    throw markNonDisclosingError(new ValidationError(t("backend.ai.automationUnresolvedVariables")));
  }

  // Validate the rendered plan with the very same limits used to read it back on confirmation.
  const parsedRendered = automationProposalSchema.safeParse({ ...input, command, rollbackCommand });
  if (!parsedRendered.success) throw markNonDisclosingError(parsedRendered.error);
  const requestedIds = unique(input.serverIds ?? []);
  const servers: Array<
    Partial<HostedEndpointRow> & {
      id: string; name: string; host: string; teamId: string | null;
      policyTags?: string[] | null;
    }
  > = [];
  let cursor: { id: string } | undefined;
  do {
    const batch = await prisma.server.findMany({
      where: {
        enabled: true,
        ...serverTeamWhere(session, "connect"),
        ...(input.targetScope === "selected" ? { id: { in: requestedIds } } : {}),
      },
      select: { ...HOSTED_ENDPOINT_SELECT, name: true, policyTags: true },
      orderBy: { id: "asc" },
      take: 500,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    servers.push(...batch);
    if (servers.length > 500) throw markNonDisclosingError(new ValidationError(t("backend.ai.invalidActionParameters")));
    cursor = batch.length === 500 ? { id: batch[batch.length - 1]!.id } : undefined;
  } while (cursor);
  // One automation runs one command on one kind of target: all Linux, or all Agent-managed Windows servers
  // (Windows nodes have no SSH channel). The OS is stamped on the task and checked again before every run.
  const operatingSystems = new Set(servers.map((server) => (server.operatingSystem ?? "LINUX").toUpperCase()));
  if (operatingSystems.size > 1) throw new HostedNonDisclosingError(t("backend.ai.automationMixedOs"));
  const operatingSystem: "LINUX" | "WINDOWS" = operatingSystems.has("WINDOWS") ? "WINDOWS" : "LINUX";
  const unmanaged = operatingSystem === "WINDOWS" ? servers.filter((server) => server.managementMode !== "AGENT") : [];
  if (unmanaged.length > 0) {
    throw new HostedServerDisclosureError(
      t("backend.ai.windowsRequiresAgent", { name: unmanaged.map((server) => server.name).join(", ") }),
      unmanaged.map((server) => ({ id: server.id, teamId: server.teamId ?? null })),
    );
  }
  const refusal = await refusalOnServers(command, servers.map((server) => server.id));
  if (refusal) {
    throw new HostedServerDisclosureError(refusal, servers.map((server) => ({ id: server.id, teamId: server.teamId ?? null })));
  }
  servers.sort((a, b) => a.name.localeCompare(b.name));
  if (input.approvalMode === "approve_once") {
    // Unattended runs need the layered policy of every target to allow them (strictest wins).
    const { policies: approvalPolicies } = await getScopedApprovalPolicies({
      targets: servers.map((server) => ({
        serverId: server.id,
        teamId: server.teamId,
        policyTags: Array.isArray(server.policyTags) ? server.policyTags : [],
      })),
      fresh: true,
    });
    if (resolveEffectivePolicyForOrigin(approvalPolicies, "AI_AUTOMATION") === "always") {
      throw markNonDisclosingError(new ForbiddenError(t("backend.ai.automationUnattendedRequiresApprove")));
    }
    const assessment = classifyCommandRisk(command, operatingSystem);
    const decision = decideCommandApproval({
      policies: approvalPolicies,
      origin: "AI_AUTOMATION",
      riskLevel: assessment.level,
      denylisted: assessment.denylisted,
      submitterMayExecute: sessionHasPermission(actor, "command:execute"),
      requestedReview: false,
    });
    if (decision.requiresApproval && !maySelfReviewCommands(actor, approvalPolicies.commandSelfReview)) {
      throw markNonDisclosingError(new ForbiddenError(t("backend.ai.automationUnattendedRequiresApprove")));
    }
  }
  if (confirmedTeamId !== undefined) {
    // Confirmation re-reads the template and the current server inventory (including frozen endpoint identity).
    const confirmedServerIds = Array.isArray(raw.serverIds)
      ? raw.serverIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const confirmedIds = new Set(confirmedServerIds);
    const confirmedFingerprints = frozenEndpointFingerprints(raw);
    const frozenByServerId =
      confirmedFingerprints && confirmedFingerprints.length === confirmedServerIds.length
        ? new Map(confirmedServerIds.map((id, index) => [id, confirmedFingerprints[index]!]))
        : null;
    // Cards proposed before Windows targets were supported could only name Linux servers.
    const confirmedOs = raw.operatingSystem === "WINDOWS" ? "WINDOWS" : "LINUX";
    const endpointsMatch = Boolean(
      frozenByServerId &&
      servers.every((server) => {
        const frozen = frozenByServerId.get(server.id);
        return typeof frozen === "string" && hostedEndpointMatches(frozen, server as HostedEndpointRow);
      }),
    );
    if (raw.command !== command || raw.teamId !== confirmedTeamId || !servers.length || confirmedOs !== operatingSystem ||
        confirmedIds.size !== confirmedServerIds.length || confirmedIds.size !== servers.length || !endpointsMatch ||
        servers.some((server) => server.teamId !== confirmedTeamId || !confirmedIds.has(server.id))) {
      throw new BusinessError(t("backend.ai.automationProposalChanged"));
    }
    // A display-name change need not invalidate the endpoints, but must not reorder a reviewed dispatch.
    const positions = new Map(confirmedServerIds.map((id, index) => [id, index]));
    servers.sort((a, b) => positions.get(a.id)! - positions.get(b.id)!);
  }
  if (!servers.length) throw new HostedNonDisclosingError(t("backend.ai.automationNoEnabledTargets"));
  if (input.targetScope === "selected" && servers.length !== requestedIds.length) {
    throw new HostedNonDisclosingError(t("backend.ai.automationSelectedTargetsUnavailable"));
  }
  const teamId = servers[0]!.teamId;
  if (!teamId || servers.some((server) => server.teamId !== teamId)) {
    throw new HostedNonDisclosingError(t("backend.ai.automationSingleCustomer"));
  }

  return {
    ...input,
    runAt,
    command,
    rollbackCommand: rollbackCommand ?? null,
    verificationCommand: input.verificationCommand ?? null,
    templateId: template?.id ?? null,
    templateName: template?.name ?? null,
    ...(template && { templateBodySource: { isBuiltin: template.isBuiltin === true, createdById: template.createdById ?? null } }),
    serverIds: servers.map((server) => server.id),
    servers: servers.map(({ id, name, host }) => ({ id, name, host })),
    [TARGET_ENDPOINTS_PARAM]: servers.map((server) => hostedEndpointFingerprint(server)),
    teamId,
    operatingSystem,
    approvalRequired: input.approvalMode === "every_run",
    timeZone: APP_TIME_ZONE,
  };
}

export async function executeAutomationProposal(
  raw: Record<string, unknown>,
  actor: HostedActionSession,
  hostedActionId: string,
  actionTeamId: string | null,
) {
  // The card's own customer, the one its targets were checked in when it was proposed.
  if (!actionTeamId) throw new BusinessError(apiCopy("apiCopy.ai.automation.noCustomer"));
  const teamId = actionTeamId;
  if (actor.currentTeamId !== teamId && !seesAllCustomers({ ...actor, currentTeamId: actor.currentTeamId ?? null })) {
    throw new BusinessError((await serviceT())("backend.ai.automationProposalChanged"));
  }
  // Verify every frozen target in that customer.
  const session = { ...actor, currentTeamId: teamId };
  const proposal = await materializeAutomationProposal(raw, session, teamId);
  if (proposal.executionMode === "now") {
    const request = await createCommandRequest(
      {
        title: commandRequestTitle("AI automation: ", proposal.name),
        command: proposal.command,
        reason: proposal.reason,
        requesterId: actor.userId,
        serverIds: proposal.serverIds,
        submissionMode: "assistant",
        approvalRequired: proposal.approvalRequired,
        teamId: proposal.teamId,
        idempotencyKey: `ai-automation:${hostedActionId}`,
      },
      session,
      undefined,
      async (tx, commandRequestId) => {
        // Refuse a target repointed since the card was proposed (rows locked FOR SHARE until commit).
        await assertFrozenHostedEndpoints(tx, null, raw);
        // Linked with the request: its outcome can come back before the card records the hand-off.
        await tx.aiHostedAction.updateMany({ where: { id: hostedActionId, commandRequestId: null }, data: { commandRequestId } });
      },
      {
        origin: "AI_AUTOMATION",
        recordEndpointReceipts: true,
      },
    );
    return {
      kind: "command_request",
      commandRequestId: request.id,
      requiresApproval: request.requiresApproval,
      targetCount: proposal.serverIds.length,
      command: proposal.command,
    };
  }

  const [hour, minute] = proposal.dailyTime?.split(":") ?? [];
  const task = await createScheduledTask({
    name: proposal.name,
    scheduleType: proposal.executionMode === "once" ? "ONCE" : "CRON",
    runAt: proposal.executionMode === "once" ? proposal.runAt : null,
    cronExpression: proposal.executionMode === "daily" ? `${Number(minute)} ${Number(hour)} * * *` : undefined,
    command: proposal.command,
    reason: proposal.reason,
    plan: proposal.plan,
    verificationCommand: proposal.verificationCommand ?? undefined,
    rollbackCommand: proposal.rollbackCommand ?? undefined,
    approvalRequired: proposal.approvalRequired,
    source: "AI",
    templateId: proposal.templateId,
    serverIds: proposal.serverIds,
    expectedEndpointFingerprints: proposal[TARGET_ENDPOINTS_PARAM],
    expectedOperatingSystem: proposal.operatingSystem,
    createdById: actor.userId,
    teamId: proposal.teamId,
  }, session, scheduledAutomationTaskId(hostedActionId));
  return {
    kind: "scheduled_task",
    scheduledTaskId: task.id,
    scheduleType: task.scheduleType,
    nextRunAt: task.nextRunAt?.toISOString() ?? null,
    requiresApprovalEveryRun: task.approvalRequired,
    targetCount: proposal.serverIds.length,
    command: proposal.command,
    timeZone: APP_TIME_ZONE,
  };
}

// A crash after the insert must leave an unambiguous link back to the card.
export function scheduledAutomationTaskId(hostedActionId: string) {
  return `ai-automation:${hostedActionId}`;
}
