import type { CommandHaltReason } from "@prisma/client";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import type { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { isRecord } from "@/lib/type-guards";
import { manualRunInitiator } from "./approval-identity";
import { isAiCommandOrigin } from "./approval-policy";
import { isOutcomeUnknown } from "./dispatch-evidence";
import { readCommandApiToken, sanitizePolicyEvidenceForViewer } from "./policy-evidence";
import type { CommandConfigReviewPreview } from "./request-config-review";
import { commandRiskAckKind, type CommandRiskAckKind } from "./risk-ack";
import type { CommandRiskLevel } from "./risk-classifier";
import { clampRolloutConcurrency } from "./schema";

const approvalReasons = ["policy_always", "denylisted_command", "risk_high", "requested", "no_execute_permission", "schedule", "assistant_review", "risk_acknowledgement"] as const;
export type CommandApprovalReason = typeof approvalReasons[number] | "unknown";

export function deriveApprovalReason(input: {
  status: string;
  decisionSource: string | null;
  effectivePolicy: string | null;
  riskLevel: string | null;
  denylisted: boolean;
  recordedReason?: unknown;
}): CommandApprovalReason | null {
  const recorded = approvalReasons.find(reason => reason === input.recordedReason);
  if (recorded) return recorded;
  // A historical policy can explain mandatory review, but cannot establish who requested it.
  const reviewed = input.decisionSource === "REVIEWER" || input.decisionSource === "SELF_REVIEW";
  if (input.status !== "PENDING_APPROVAL" && input.status !== "REJECTED" && !reviewed) return null;
  if (input.effectivePolicy === "always") return "policy_always";
  if (input.denylisted && input.effectivePolicy === "high_risk") return "denylisted_command";
  if (input.effectivePolicy === "high_risk" && (input.riskLevel === "high" || input.riskLevel === "critical")) return "risk_high";
  return "unknown";
}

export function mapCommandRequest(
  request: Awaited<
    ReturnType<typeof prisma.commandRequest.findMany>
  >[number] & {
    _count: { targets: number };
    requester: { id: string; username: string; displayName: string | null };
    approvals: Array<Record<string, unknown>>;
    targets: Array<Record<string, unknown>>;
    executionLogs: Array<Record<string, unknown>>;
  },
  viewer?: { isGlobalAdmin: boolean; configChangePreview?: CommandConfigReviewPreview | null; commandHidden?: boolean },
) {
  const targets = request.targets.map((target) => {
    const server = target.server as { id: string; name: string; host: string; port: number; teamId: string | null; operatingSystem?: string | null } | undefined;
    const visible = server && server.teamId === request.teamId;
    return {
      id: target.id as string,
      status: target.status as string,
      dispatchOrder: typeof target.dispatchOrder === "number" ? target.dispatchOrder : 0,
      skipReason: (target.skipReason as CommandHaltReason | null) ?? null,
      executionChannel: (target.executionChannel as string | null) ?? null,
      fallbackReason: (target.fallbackReason as string | null) ?? null,
      outcomeUnknown: isOutcomeUnknown({ status: target.status as string, outcomeUnknown: target.outcomeUnknown }),
      server: visible ? { id: server.id, name: server.name, host: server.host, port: server.port } : null,
      finishedAt: target.finishedAt instanceof Date ? target.finishedAt.toISOString() : target.finishedAt as string | undefined,
      createdAt: target.createdAt instanceof Date ? target.createdAt.toISOString() : target.createdAt as string | undefined,
      updatedAt: target.updatedAt instanceof Date ? target.updatedAt.toISOString() : target.updatedAt as string | undefined,
    };
  });
  const logs = request.executionLogs;
  const runInitiatorId = manualRunInitiator(request.idempotencyKey);
  const origin = request.origin;
  const riskReasons = Array.isArray(request.riskReasons)
    ? request.riskReasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  const visibleServerIds = new Set(
    targets
      .map((target) => target.server?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const policyEvidence = sanitizePolicyEvidenceForViewer(request.policyEvidence, {
    isGlobalAdmin: viewer?.isGlobalAdmin ?? false,
    visibleServerIds,
  });
  const commandHidden = viewer?.commandHidden === true;
  const titleHidden = commandHidden && isCommandDerivedTitle(request.title, request.command);
  const riskAck = commandRiskAckKind(
    request,
    request.targets.map((target) => (target.server as { operatingSystem?: string | null } | undefined)?.operatingSystem),
  );
  const riskAckKind: CommandRiskAckKind | null = viewer?.configChangePreview?.protected ? "protected_config" : riskAck;
  const riskLevel = (request.riskLevel as CommandRiskLevel | null) ?? null;
  return {
    id: request.id,
    title: titleHidden ? "" : request.title,
    titleHidden,
    // The text belongs to its body owner (see resolveCommandBodyOwners): left out for anyone else but an approver.
    command: commandHidden ? "" : request.command,
    commandHidden,
    reason: request.reason,
    status: request.status,
    initiatedByType: request.initiatedByType,
    origin,
    riskLevel,
    riskReasons,
    decisionSource: request.decisionSource ?? null,
    policyEvidence,
    configChangePreview: viewer?.configChangePreview ?? null,
    denylisted: riskAck === "denylisted",
    // Approving takes an explicit acknowledgement, and the request is left out of batch approval.
    requiresCriticalAck: riskAckKind !== null,
    riskAckKind,
    approvalReason: deriveApprovalReason({
      recordedReason: isRecord(request.policyEvidence) ? request.policyEvidence.approvalReason : null,
      status: request.status,
      decisionSource: request.decisionSource ?? null,
      effectivePolicy: policyEvidence?.effectivePolicy ?? null,
      riskLevel,
      denylisted: riskAck === "denylisted",
    }),
    canaryFirst: request.canaryFirst === true,
    maxConcurrency: clampRolloutConcurrency(request.maxConcurrency),
    stopOnFailure: request.stopOnFailure === true,
    haltReason: (request.haltReason as CommandHaltReason | null) ?? null,
    haltedAt: request.haltedAt instanceof Date ? request.haltedAt.toISOString() : (request.haltedAt as string | null) ?? null,
    requesterId: request.requesterId,
    runInitiatorId,
    createdAt: request.createdAt?.toISOString?.() ?? request.createdAt,
    updatedAt: request.updatedAt?.toISOString?.() ?? request.updatedAt,
    requester: request.requester,
    apiToken: readCommandApiToken(request.policyEvidence),
    approvals: request.approvals.map(
      (
        a: Record<string, unknown> & {
          createdAt?: Date | string;
          approved?: boolean;
          approver?: {
            id: string;
            username: string;
            displayName: string | null;
          };
          comment?: string | null;
        },
      ) => ({
        approved: a.approved as boolean,
        approver: a.approver as {
          id: string;
          username: string;
          displayName: string | null;
        },
        comment: (a.comment as string | null) ?? null,
        createdAt:
          a.createdAt instanceof Date ? a.createdAt.toISOString() : a.createdAt,
      }),
    ),
    targets,
    targetCount: request._count.targets,
    executionLogs: logs.map(
      (
        log: Record<string, unknown> & {
          id?: string;
          createdAt?: Date | string;
          summary?: string;
          exitCode?: number | null;
          stdout?: string | null;
          stderr?: string | null;
        },
      ) => ({
        id: log.id as string | undefined,
        summary: (log.summary as string) ?? "",
        exitCode: (log.exitCode as number | null) ?? null,
        stdout: (log.stdout as string | null) ?? null,
        stderr: (log.stderr as string | null) ?? null,
        createdAt:
          log.createdAt instanceof Date
            ? log.createdAt.toISOString()
            : log.createdAt,
      }),
    ),
    approvalStateLabel:
      request.status === "PENDING_APPROVAL"
        ? t("backend.command.approvalState.pending")
        : request.status === "APPROVED"
          ? t("backend.command.approvalState.approved")
          : request.status === "REJECTED"
            ? t("backend.command.approvalState.rejected")
            : request.status,
    targetSummary: targets.map((target) => `${target.server?.name ?? target.id} · ${target.status}`),
    latestApproval: request.approvals[0]
      ? {
          approved: request.approvals[0].approved as boolean,
          approver: request.approvals[0].approver as {
            id: string;
            username: string;
            displayName: string | null;
          },
          comment: (request.approvals[0].comment as string | null) ?? null,
          createdAt:
            request.approvals[0].createdAt instanceof Date
              ? request.approvals[0].createdAt.toISOString()
              : request.approvals[0].createdAt,
        }
      : null,
    latestLog: logs[0]
      ? {
          id: logs[0].id as string | undefined,
          summary: (logs[0].summary as string) ?? "",
          exitCode:
            (logs[0].exitCode as number | null) ?? null,
          stdout: (logs[0].stdout as string | null) ?? null,
          stderr: (logs[0].stderr as string | null) ?? null,
          createdAt:
            logs[0].createdAt instanceof Date
              ? logs[0].createdAt.toISOString()
              : logs[0].createdAt,
        }
      : null,
    isAssistantInitiated: isAiCommandOrigin(origin),
  };
}
