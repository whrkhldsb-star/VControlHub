/** Provider and conversation CRUD for the AI service. */
import type { AiAutomationMode } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getAiConversationListLimit } from "@/lib/settings/runtime";
import {
	assertRequestedAutomationModeAllowed,
	conversationOwnerWhere,
	validatePinnedServerIds,
	withAutomationCeiling,
	withDisclosablePins,
} from "./conversation-access";

export {
	createProvider,
	deleteProvider,
	getProviderById,
	listChatProviders,
	listProviders,
	migrateLegacyProviderKeys,
	normalizeProviderBaseUrl,
	safeDecryptApiKey,
	updateProvider,
	type CreateProviderInput,
	type UpdateProviderInput,
} from "./provider-crud";
export { disclosablePinnedServerIds, pinnedAutomationCeiling } from "./conversation-access";
export { getConversationById, type WithheldReason } from "./conversation-history";

export interface CreateConversationInput {
	title?: string;
	providerId: string;
	model: string;
	systemPrompt?: string;
	temperature?: number;
	maxTokens?: number;
	topP?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	enableVision?: boolean;
	hostingEnabled?: boolean;
	automationMode?: AiAutomationMode;
	automationModeTtlMinutes?: number;
	pinnedServerIds?: string[];
}

export interface UpdateConversationInput {
	title?: string;
	model?: string;
	systemPrompt?: string;
	temperature?: number;
	maxTokens?: number;
	topP?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	enableVision?: boolean;
	hostingEnabled?: boolean;
	automationMode?: AiAutomationMode;
	automationModeTtlMinutes?: number;
	pinnedServerIds?: string[];
}

export async function createConversation(input: CreateConversationInput, session: TeamSession) {
	const owner = conversationOwnerWhere(session);
	// Ownership gate: never allow binding another user's provider (IDOR + secret exposure).
	const provider = await prisma.aiProvider.findFirst({
		where: { id: input.providerId, createdBy: session.userId },
	});
	if (!provider) throw new NotFoundError(t("backend.ai.aiProviderNotFound"));

	const modeResolution = await assertRequestedAutomationModeAllowed(
		input.automationMode ?? "ASSISTED",
		session,
		input.automationModeTtlMinutes,
	);
	const pinnedServerIds = await validatePinnedServerIds(input.pinnedServerIds, session);

	const created = await prisma.aiConversation.create({
		data: {
			title: input.title?.trim() || "New conversation",
			providerId: input.providerId,
			model: input.model,
			systemPrompt: input.systemPrompt ?? null,
			temperature: input.temperature,
			maxTokens: input.maxTokens,
			topP: input.topP,
			frequencyPenalty: input.frequencyPenalty,
			presencePenalty: input.presencePenalty,
			enableVision: input.enableVision ?? false,
			// Server tools are on by default for an account that may use them (server:ssh): in the default Confirm
			// mode every change still waits for the user, and a new conversation no longer answers "I cannot
			// reach your servers" until a switch buried in the settings is found. A token-authenticated API
			// client keeps choosing explicitly.
			hostingEnabled: input.hostingEnabled ?? (!verifiedBearerTokenId(session) && sessionHasPermission(session, "server:ssh")),
			automationMode: modeResolution.mode,
			...(modeResolution.expiresAt !== null ? { automationModeExpiresAt: modeResolution.expiresAt } : {}),
			...(pinnedServerIds !== undefined ? { pinnedServerIds } : {}),
			...owner,
		},
		// Never include provider.apiKey ciphertext on conversation create responses.
		include: {
			provider: { select: { id: true, name: true, type: true } },
		},
	});
	// Responses disclose only the pins the viewer may see; the ceiling is resolved from the stored set.
	return (await withDisclosablePins(await withAutomationCeiling([created]), session))[0]!;
}

export async function listConversations(session: TeamSession) {
	if (!session.currentTeamId && !seesAllCustomers(session)) return [];
	const limit = await getAiConversationListLimit();
	const rows = await prisma.aiConversation.findMany({
		where: conversationOwnerWhere(session),
		orderBy: { updatedAt: "desc" },
		take: limit,
		include: { provider: { select: { id: true, name: true, type: true } } },
	});
	// A list item only displays its pins: the ones the viewer may no longer read are left out.
	return withDisclosablePins(await withAutomationCeiling(Array.isArray(rows) ? rows : []), session);
}

export async function updateConversation(id: string, session: TeamSession, input: UpdateConversationInput) {
	const data: Record<string, unknown> = {};
	if (input.title !== undefined) data.title = input.title.trim();
	if (input.model !== undefined) data.model = input.model;
	if (input.systemPrompt !== undefined) data.systemPrompt = input.systemPrompt;
	if (input.temperature !== undefined) data.temperature = input.temperature;
	if (input.maxTokens !== undefined) data.maxTokens = input.maxTokens;
	if (input.topP !== undefined) data.topP = input.topP;
	if (input.frequencyPenalty !== undefined) data.frequencyPenalty = input.frequencyPenalty;
	if (input.presencePenalty !== undefined) data.presencePenalty = input.presencePenalty;
	if (input.enableVision !== undefined) data.enableVision = input.enableVision;
	if (input.hostingEnabled !== undefined) data.hostingEnabled = input.hostingEnabled;
	if (input.automationMode !== undefined) {
		const resolved = await assertRequestedAutomationModeAllowed(
			input.automationMode,
			session,
			input.automationModeTtlMinutes,
		);
		data.automationMode = resolved.mode;
		data.automationModeExpiresAt = resolved.expiresAt;
	}
	if (input.pinnedServerIds !== undefined) {
		data.pinnedServerIds = await validatePinnedServerIds(input.pinnedServerIds, session);
	}

	const owner = conversationOwnerWhere(session);
	const updated = await prisma.$transaction(async (tx) => {
		const [row] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`SELECT "updatedAt" FROM ai_conversations
			WHERE id = ${id} AND "createdBy" = ${owner.createdBy} AND "teamId" IS NOT DISTINCT FROM ${owner.teamId} FOR UPDATE`;
		if (!row) throw new NotFoundError(t("backend.ai.conversationNotFound"));
		return tx.aiConversation.update({
			where: { id, ...owner }, data: { ...data, updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)) },
			include: { provider: { select: { id: true, name: true, type: true } } },
		});
	});
	// The response discloses only the pins the viewer may still see; the stored set is unchanged.
	return (await withDisclosablePins(await withAutomationCeiling([updated]), session))[0]!;
}

export async function deleteConversation(id: string, session: TeamSession) {
	// The database cascades the same scoped deletion to messages and action cards.
	const deleted = await prisma.aiConversation.deleteMany({ where: { id, ...conversationOwnerWhere(session) } });
	if (!deleted.count) throw new NotFoundError(t("backend.ai.conversationNotFound"));
}

export async function clearConversationMessages(id: string, session: TeamSession) {
	const owner = conversationOwnerWhere(session);
	await prisma.$transaction(async (tx) => {
		const advanced = await tx.$executeRaw`UPDATE ai_conversations
			SET "updatedAt" = GREATEST((clock_timestamp() AT TIME ZONE 'UTC'), "updatedAt" + interval '1 millisecond')
			WHERE id = ${id} AND "createdBy" = ${owner.createdBy} AND "teamId" IS NOT DISTINCT FROM ${owner.teamId}`;
		if (!advanced) throw new NotFoundError(t("backend.ai.conversationNotFound"));
		await tx.aiMessage.deleteMany({ where: { conversationId: id } });
	});
}
