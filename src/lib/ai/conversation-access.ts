import type { AiAutomationMode } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { resolveEffectiveAutomationMode } from "./execution-mode";
import { ceilingModeOf, MODE_RANK } from "./execution-mode-rules";
import { clampFullAutoTtlMinutes } from "./execution-mode-limits";
import { resolveHostedPolicies } from "./hosted-policy";
import { loadServerDisclosureGrants } from "./hosted-disclosure";

export function conversationOwnerWhere(session: TeamSession) {
  if (!session.currentTeamId && !seesAllCustomers(session)) {
    throw new ForbiddenError(t("backend.team.activeTeamRequired"));
  }
  return { createdBy: session.userId, teamId: session.currentTeamId ?? null };
}

/**
 * The pinned servers a viewer may see now (a server-read grant, in their scope): the pins the page shows and the
 * switcher sends back with a grant. The stored pin set keeps scoping AUTO / FULL_AUTO execution, so pins hidden from
 * the viewer never broaden it. `db` is the transaction holding the conversation row when the answer must be locked.
 */
export async function disclosablePinnedServerIds(
  ids: readonly string[],
  session: TeamSession,
  db?: Parameters<typeof loadServerDisclosureGrants>[2],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const grants = await loadServerDisclosureGrants(session, ids, db);
  return ids.filter((id) => grants.read.has(id));
}

export async function withDisclosablePins<T extends { pinnedServerIds?: string[] | null }>(rows: T[], session: TeamSession) {
  const all = [...new Set(rows.flatMap((row) => row.pinnedServerIds ?? []))];
  // A saved pin can be outside the bounded picker. Resolve its name under the same read grant as its id.
  const servers = all.length && sessionHasPermission(session, "server:read")
    ? await prisma.server.findMany({ where: { id: { in: all }, AND: [serverTeamWhere(session)] }, select: { id: true, name: true } })
    : [];
  const names = new Map(servers.map(({ id, name }) => [id, name]));
  return rows.map((row) => {
    const pinnedServerIds = (row.pinnedServerIds ?? []).filter((id) => names.has(id));
    return { ...row, pinnedServerIds, pinnedServerNames: pinnedServerIds.map((id) => names.get(id)!) };
  });
}

/**
 * The execution-mode ceiling the pinned servers' layered policy (customer / tag overrides, strictest across
 * them) puts on a conversation, when it is lower than the platform's: Auto and Full auto then never go above it
 * for those servers. It was applied silently: the switcher showed "Auto" while every change still asked. Null
 * when nothing is pinned, the policy does not lower the platform ceiling, or it cannot be read.
 */
export async function pinnedAutomationCeiling(pinnedServerIds: readonly string[]): Promise<AiAutomationMode | null> {
  if (pinnedServerIds.length === 0) return null;
  try {
    const resolution = await resolveHostedPolicies({ serverIds: pinnedServerIds });
    const scoped = ceilingModeOf(resolution.policies.aiMaxAutomationMode);
    const platform = ceilingModeOf(resolution.platform.aiMaxAutomationMode);
    return MODE_RANK[scoped] < MODE_RANK[platform] ? scoped : null;
  } catch {
    return null;
  }
}

/** Adds `automationCeiling` to conversation rows (one policy resolution per distinct set of pins). */
export async function withAutomationCeiling<T extends { pinnedServerIds?: string[] | null }>(rows: T[]): Promise<Array<T & { automationCeiling: AiAutomationMode | null }>> {
  const cache = new Map<string, Promise<AiAutomationMode | null>>();
  return Promise.all(rows.map(async (row) => {
    const pins = row.pinnedServerIds ?? [];
    const key = [...pins].sort().join(",");
    if (!cache.has(key)) cache.set(key, pinnedAutomationCeiling(pins));
    return { ...row, automationCeiling: await cache.get(key)! };
  }));
}

export async function validatePinnedServerIds(rawIds: string[] | undefined, session: TeamSession): Promise<string[] | undefined> {
  if (rawIds === undefined) return undefined;
  const uniqueIds = Array.from(new Set(rawIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const visible = await prisma.server.findMany({
    where: { id: { in: uniqueIds }, enabled: true, AND: [serverTeamWhere(session, "connect")] },
    select: { id: true },
  });
  if (visible.length !== uniqueIds.length) {
    throw new ValidationError(t("backend.command.targetsOutOfScope"));
  }
  return uniqueIds;
}

export async function assertRequestedAutomationModeAllowed(
  mode: AiAutomationMode,
  session: TeamSession,
  ttlMinutes?: number,
): Promise<{ mode: AiAutomationMode; expiresAt: Date | null }> {
  if (mode === "PLAN_ONLY" || mode === "ASSISTED") {
    return { mode, expiresAt: null };
  }
  const viaToken = Boolean(verifiedBearerTokenId(session));
  // A Full auto grant is checked with the window it gets: without one it would count as expired.
  let expiresAt: Date | null = null;
  if (mode === "FULL_AUTO") {
    // Existing windows keep their stored expiry. Only a new grant or explicit renewal reads the live cap.
    const { getAiMaxFullAutoTtlMinutes } = await import("@/lib/settings/service");
    const clampedMinutes = clampFullAutoTtlMinutes(ttlMinutes, await getAiMaxFullAutoTtlMinutes());
    expiresAt = new Date(Date.now() + clampedMinutes * 60_000);
  }
  // The conversation-wide ceiling (no target yet): each action is capped again by its own targets' policy.
  const { policies } = await getScopedApprovalPolicies({ targets: [], fresh: true });
  const resolved = resolveEffectiveAutomationMode({
    requestedMode: mode,
    expiresAt,
    policies,
    session,
    viaToken,
  });
  if (MODE_RANK[resolved.effectiveMode] < MODE_RANK[mode]) {
    const permission = mode === "FULL_AUTO" ? "ai:action:full-auto" : "ai:action:auto";
    throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission }));
  }
  return { mode, expiresAt };
}

export const HOSTED_ACTION_SELECT = {
  id: true,
  conversationId: true,
  messageId: true,
  toolCallId: true,
  serverId: true,
  targetServerIds: true,
  teamId: true,
  actionType: true,
  actionName: true,
  params: true,
  status: true,
  riskLevel: true,
  effectiveRisk: true,
  riskReasons: true,
  decisionSource: true,
  modeAtDecision: true,
  commandRequestId: true,
  autoApproved: true,
  result: true,
  errorMessage: true,
  createdAt: true,
  approvedAt: true,
  executedAt: true,
  completedAt: true,
} as const;

export const MESSAGE_TAKE = 500;

export async function loadOwnedConversation(
  id: string,
  session: TeamSession,
  before?: { createdAt: Date; id: string },
) {
  const conv = await prisma.aiConversation.findFirst({
    where: { id, ...conversationOwnerWhere(session) },
    include: {
      // Exclude apiKey ciphertext from API-facing conversation payloads.
      provider: { select: { id: true, name: true, type: true } },
      // Latest window first, then reverse to chronological for UI. The id
      // orders turns written within one millisecond (an assistant turn and
      // its tool results): by createdAt alone a result could precede its
      // call, be dropped from the history, and leave the call unanswered.
      messages: {
        ...(before && { where: { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] } }),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: MESSAGE_TAKE,
        include: {
          hostedActions: {
            orderBy: { createdAt: "asc" },
            select: HOSTED_ACTION_SELECT,
          },
        },
      },
    },
  });
  if (!conv) throw new NotFoundError(t("backend.ai.conversationNotFound"));
  return conv;
}
