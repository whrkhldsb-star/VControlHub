import type { AiAutomationMode } from "@prisma/client";
import { seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import {
	mapSettingCeilingToMode,
	MODE_RANK,
	resolveEffectiveAutomationMode,
} from "./execution-mode";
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
 * The pinned servers a viewer may see now (a server-read grant, in their scope). Only disclosure uses this list:
 * the stored pin set keeps scoping AUTO / FULL_AUTO execution, so pins hidden from the viewer never broaden it.
 */
export async function disclosablePinnedServerIds(ids: readonly string[], session: TeamSession): Promise<string[]> {
	if (ids.length === 0) return [];
	const grants = await loadServerDisclosureGrants(session, ids);
	return ids.filter((id) => grants.read.has(id));
}

export async function withDisclosablePins<T extends { pinnedServerIds?: string[] | null }>(rows: T[], session: TeamSession): Promise<T[]> {
	const all = [...new Set(rows.flatMap((row) => row.pinnedServerIds ?? []))];
	if (all.length === 0) return rows.map((row) => ({ ...row, pinnedServerIds: [] }));
	const grants = await loadServerDisclosureGrants(session, all);
	return rows.map((row) => ({ ...row, pinnedServerIds: (row.pinnedServerIds ?? []).filter((id) => grants.read.has(id)) }));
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
		const scoped = mapSettingCeilingToMode(resolution.policies.aiMaxAutomationMode);
		const platform = mapSettingCeilingToMode(resolution.platform.aiMaxAutomationMode);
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
	// The conversation-wide ceiling (no target yet): each action is capped again by its own targets' policy.
	const { policies } = await getScopedApprovalPolicies({ targets: [], fresh: true });
	const resolved = resolveEffectiveAutomationMode({
		requestedMode: mode,
		policies,
		session,
		viaToken,
	});
	if (MODE_RANK[resolved.effectiveMode] < MODE_RANK[mode]) {
		const permission = mode === "FULL_AUTO" ? "ai:action:full-auto" : "ai:action:auto";
		throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission }));
	}
	if (mode === "FULL_AUTO") {
		// Existing windows keep their stored expiry. Only a new grant or explicit renewal reads the live cap.
		const { getAiMaxFullAutoTtlMinutes } = await import("@/lib/settings/service");
		const clampedMinutes = clampFullAutoTtlMinutes(ttlMinutes, await getAiMaxFullAutoTtlMinutes());
		return { mode, expiresAt: new Date(Date.now() + clampedMinutes * 60_000) };
	}
	return { mode, expiresAt: null };
}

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
						select: {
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
						},
					},
				},
			},
		},
	});
	if (!conv) throw new NotFoundError(t("backend.ai.conversationNotFound"));
	return conv;
}
