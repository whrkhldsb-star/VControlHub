import type { Prisma } from "@prisma/client";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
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
import { RECENT_COMMAND_LOG_LIMIT } from "./visibility";

/** What a list or detail read of a command request loads: what mapCommandRequest shows. */
export const COMMAND_LIST_INCLUDE = {
  requester: { select: { id: true, username: true, displayName: true } },
  approvals: {
    orderBy: { createdAt: "desc" },
    take: 10,
    include: {
      approver: { select: { id: true, username: true, displayName: true } },
    },
  },
  targets: {
    orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    select: {
      id: true, status: true, dispatchOrder: true, skipReason: true, executionChannel: true, fallbackReason: true, outcomeUnknown: true, finishedAt: true,
      server: { select: { id: true, name: true, host: true, port: true, teamId: true, operatingSystem: true } },
    },
  },
  executionLogs: { orderBy: { createdAt: "desc" }, take: RECENT_COMMAND_LOG_LIMIT },
} satisfies Prisma.CommandRequestInclude;

type CommandListRow = Prisma.CommandRequestGetPayload<{ include: typeof COMMAND_LIST_INCLUDE }>;
type CommandApprovalRow = CommandListRow["approvals"][number];
type CommandLogRow = CommandListRow["executionLogs"][number];

function approvalView(approval: CommandApprovalRow) {
  return { approved: approval.approved, approver: approval.approver, comment: approval.comment, createdAt: approval.createdAt.toISOString() };
}

/** An execution log is a sentence; the output fields stay in the answer, always empty, for its readers. */
function logView(log: CommandLogRow) {
  return { id: log.id, summary: log.summary, exitCode: null, stdout: null, stderr: null, createdAt: log.createdAt.toISOString() };
}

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
  request: CommandListRow & { _count: { targets: number } },
  viewer?: { isGlobalAdmin: boolean; configChangePreview?: CommandConfigReviewPreview | null; commandHidden?: boolean },
) {
  const targets = request.targets.map((target) => {
    const { server } = target;
    return {
      id: target.id,
      status: target.status,
      dispatchOrder: target.dispatchOrder,
      skipReason: target.skipReason,
      executionChannel: target.executionChannel,
      fallbackReason: target.fallbackReason,
      outcomeUnknown: isOutcomeUnknown(target),
      server: server.teamId === request.teamId ? { id: server.id, name: server.name, host: server.host, port: server.port } : null,
      finishedAt: target.finishedAt?.toISOString() ?? null,
    };
  });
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
  const riskAck = commandRiskAckKind(request, request.targets.map((target) => target.server.operatingSystem));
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
    canaryFirst: request.canaryFirst,
    maxConcurrency: clampRolloutConcurrency(request.maxConcurrency),
    stopOnFailure: request.stopOnFailure,
    haltReason: request.haltReason,
    haltedAt: request.haltedAt?.toISOString() ?? null,
    requesterId: request.requesterId,
    runInitiatorId,
    createdAt: request.createdAt.toISOString(),
    updatedAt: request.updatedAt.toISOString(),
    requester: request.requester,
    apiToken: readCommandApiToken(request.policyEvidence),
    approvals: request.approvals.map(approvalView),
    targets,
    targetCount: request._count.targets,
    executionLogs: request.executionLogs.map(logView),
    approvalStateLabel:
      request.status === "PENDING_APPROVAL"
        ? t("backend.command.approvalState.pending")
        : request.status === "APPROVED"
          ? t("backend.command.approvalState.approved")
          : request.status === "REJECTED"
            ? t("backend.command.approvalState.rejected")
            : request.status,
    targetSummary: targets.map((target) => `${target.server?.name ?? target.id} · ${target.status}`),
    latestApproval: request.approvals[0] ? approvalView(request.approvals[0]) : null,
    latestLog: request.executionLogs[0] ? logView(request.executionLogs[0]) : null,
    isAssistantInitiated: isAiCommandOrigin(origin),
  };
}
