/**
 * AI service — CRUD layer for AI providers and conversations.
 *
 * Extracted from the previous `lib/ai/service.ts` god-file as part of R28.
 * The runtime functions (model-fetching, chat-completion) live in
 * `./service-runtime`; DTO serializers in `./service-serialize`; this
 * module owns the prisma CRUD paths plus the input types.
 */
import type { AiAutomationMode } from "@prisma/client";
import { collectHostedActionServerIds, sanitizeHostedActionForVisibleServers } from "./hosted-snapshot";
import { sanitizeStoredActionResult } from "./hosted-outcome";
import {
	actionDisclosure,
	cardSourceDependencies,
	decodeAssistantDisclosure,
	DISCLOSURE_ACTION_SELECT,
	evaluateDisclosureDependencies,
	knowledgeBasesOfAction,
	legacyAssistantCouldQuote,
	listingFieldsStillVisible,
	listingBodiesVisible,
	loadDeletedServerIds,
	loadServerDisclosureGrants,
	loadVisibleKnowledgeBases,
	reprojectStoredQueryResult,
	serverDependencyVisible,
	sourceOnlyLostToDeletion,
	type DisclosedServerDependency,
	type DisclosureActionRow,
	type DisclosureDependencies,
} from "./hosted-disclosure";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isUniqueViolation, prisma } from "@/lib/db";
import { encrypt, decrypt, isEncrypted } from "@/lib/crypto/service";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { localizeSchemaMessage } from "@/lib/i18n/schema-copy";
import { seesAllCustomers, serverTeamWhere, teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import {
	mapSettingCeilingToMode,
	MODE_RANK,
	resolveEffectiveAutomationMode,
} from "./execution-mode";
import { clampFullAutoTtlMinutes } from "./execution-mode-limits";
import { resolveHostedPolicies } from "./hosted-policy";
import { isInterruptedMarkerMessage } from "./chat-message-payload";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { getAiConversationListLimit, getAiProviderListLimit } from "@/lib/runtime-settings/service";
import { normalizePublicHttpUrl } from "@/lib/storage/direct-access-url";
import { isLinkLocalAddress } from "@/lib/security/pinned-fetch";
import { aiProviderTypeSchema, providerModelIdSchema, providerModelListSchema, type AiProviderType } from "./schema";
import { checkProviderTransport, allowsKeylessProvider, resolveDefaultProviderBaseUrl, isListedPrivateProviderHost, providerApiRoot } from "./provider-http";

import { providerEndpointChanged, requiresExplicitDefaultModel } from "./provider-endpoint";

/* ── Helpers ─────────────────────────────────────────────────── */

/**
 * The provider's API key as it is sent to the provider. A stored key that cannot be decrypted (the encryption key
 * changed, the row was damaged) is reported, not sent as it is: the ciphertext went out as the API key before.
 */
export function safeDecryptApiKey(stored: string): string {
	if (!isEncrypted(stored)) return stored;
	try {
		return decrypt(stored);
	} catch {
		throw new BusinessError(t("backend.ai.providerKeyUnreadable"));
	}
}

export function normalizeProviderBaseUrl(value: string | undefined, type?: string) {
	const raw = value?.trim() || resolveDefaultProviderBaseUrl(type);
	providerApiRoot(raw, type);
	// A host the operator listed in AI_PROVIDER_PRIVATE_HOSTS may be a private or loopback address
	// ("http://192.168.1.20:11434/v1"); the scheme and credential rules still apply, link-local never passes.
	if (isListedPrivateProviderHost(raw)) {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError(t("backend.ai.aiProviderUrlMustUseHttpS"));
		if (url.username || url.password) throw new ValidationError(t("backend.ai.aiProviderUrlMustNotContainCredentials"));
		if (isLinkLocalAddress(url.hostname)) throw new ValidationError(t("backend.ai.aiProviderUrlMustNotPointToA"));
		checkProviderTransport(url);
		url.hash = "";
		return url.toString();
	}
	const normalized = normalizePublicHttpUrl(raw);
	checkProviderTransport(new URL(normalized));
	return normalized;
}

/* ── Types ───────────────────────────────────────────────────── */

export interface CreateProviderInput {
	name: string;
	type?: string;
	apiKey: string;
	baseUrl?: string;
	defaultModel?: string;
	availableModels?: string[];
	isDefault?: boolean;
	enabled?: boolean;
	settings?: Record<string, unknown>;
	createdBy: string;
}

export interface UpdateProviderInput {
	name?: string;
	type?: string;
	apiKey?: string;
	expectedEndpoint?: { type: string; baseUrl: string };
	baseUrl?: string;
	defaultModel?: string;
	availableModels?: string[];
	isDefault?: boolean;
	enabled?: boolean;
	settings?: Record<string, unknown>;
}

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

/* ── Provider CRUD ───────────────────────────────────────────── */

const AI_PROVIDER_LIST_SELECT = {
	id: true,
	name: true,
	type: true,
	apiKey: true,
	baseUrl: true,
	defaultModel: true,
	availableModels: true,
	isDefault: true,
	enabled: true,
	settings: true,
	createdAt: true,
	updatedAt: true,
} as const;

/* ── Provider CRUD ───────────────────────────────────────────── */

function resolveProviderType(raw: string | undefined): AiProviderType {
	if (raw === undefined || raw.trim() === "") return "OPENAI_COMPATIBLE";
	const parsed = aiProviderTypeSchema.safeParse(raw.trim());
	if (!parsed.success) {
		throw new ValidationError(t("backend.ai.invalidProviderType"));
	}
	return parsed.data;
}

function requireModelForProviderType(model: string | undefined, type: string, previousType?: string) {
	if (requiresExplicitDefaultModel(type, previousType) && !model?.trim()) {
		throw new ValidationError(localizeSchemaMessage("Missing model", currentCopyLocale() ?? "en"), { field: "defaultModel" });
	}
}

export async function createProvider(input: CreateProviderInput) {
	if (!input.name.trim()) throw new ValidationError(t("backend.ai.providerNameIsRequired"));

	const providerType = resolveProviderType(input.type);
	const normalizedBaseUrl = normalizeProviderBaseUrl(input.baseUrl, providerType);
	const normalizedModels = providerModelListSchema.parse(input.availableModels?.filter((model) => model.trim()) ?? []);
	requireModelForProviderType(input.defaultModel, providerType);
	const defaultModel = providerModelIdSchema.parse(input.defaultModel?.trim() || "gpt-4o");
	const key = input.apiKey.trim();
	if (!key && !allowsKeylessProvider(normalizedBaseUrl, providerType)) throw new ValidationError(t("backend.ai.apiKeyIsRequired"));
	const encryptedKey = key ? encrypt(key) : "";

	// The default moves in the same transaction as the write: a create
	// refused for a name the user already has used to leave them with no
	// default provider at all.
	return withProviderNameCheck(() => prisma.$transaction(async (tx) => {
		if (input.isDefault) {
			// Two concurrent "new default" creates each clear the defaults they
			// can see, then insert: both rows would stay default.
			await lockForTransaction(tx, "ai-provider-default", input.createdBy);
			await tx.aiProvider.updateMany({
				where: { isDefault: true, createdBy: input.createdBy },
				data: { isDefault: false },
			});
		}

		return tx.aiProvider.create({
			data: {
				name: input.name.trim(),
				type: providerType,
				apiKey: encryptedKey,
				baseUrl: normalizedBaseUrl,
				defaultModel,
				availableModels: JSON.stringify(normalizedModels),
				isDefault: input.isDefault ?? false,
				enabled: input.enabled ?? true,
				settings: input.settings ? (input.settings as object) : undefined,
				createdBy: input.createdBy,
			},
			select: AI_PROVIDER_LIST_SELECT,
		});
	}));
}

/** Provider names are unique per user; say so instead of a database error. */
async function withProviderNameCheck<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (error) {
		if (isUniqueViolation(error)) throw new ValidationError(t("backend.ai.providerNameTaken"));
		throw error;
	}
}

async function upgradeStoredProviderKey<T extends { id: string; apiKey: string }>(row: T): Promise<T> {
	if (!row.apiKey || isEncrypted(row.apiKey)) return row;
	const apiKey = encrypt(row.apiKey);
	await prisma.aiProvider.updateMany({ where: { id: row.id, apiKey: row.apiKey }, data: { apiKey } });
	return { ...row, apiKey };
}

/** Upgrade dormant as well as active legacy rows when the AI worker starts. The CAS preserves a concurrent key rotation. */
export async function migrateLegacyProviderKeys() {
	let after: string | undefined;
	for (;;) {
		const rows: Array<{ id: string; apiKey: string }> = await prisma.aiProvider.findMany({
			where: { apiKey: { not: "" }, ...(after && { id: { gt: after } }) },
			select: { id: true, apiKey: true }, orderBy: { id: "asc" }, take: 50,
		});
		for (const row of rows) await upgradeStoredProviderKey(row);
		if (rows.length < 50) return;
		after = rows[rows.length - 1]!.id;
	}
}

export async function listChatProviders(userId: string) {
	return prisma.aiProvider.findMany({
		where: { createdBy: userId, enabled: true },
		orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
		take: await getAiProviderListLimit(),
		select: { id: true, name: true, type: true, defaultModel: true, availableModels: true, isDefault: true, enabled: true },
	});
}

export async function listProviders(userId: string) {
	const limit = await getAiProviderListLimit();
	const rows = await prisma.aiProvider.findMany({
		where: { createdBy: userId },
		orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
		take: limit,
		select: AI_PROVIDER_LIST_SELECT,
	});
	return Promise.all(rows.map(upgradeStoredProviderKey));
}

export async function getProviderById(id: string, userId: string) {
	const provider = await prisma.aiProvider.findFirst({
		where: { id, createdBy: userId },
		select: AI_PROVIDER_LIST_SELECT,
	});
	if (!provider) throw new NotFoundError(t("backend.ai.providerNotFound"));
	return upgradeStoredProviderKey(provider);
}

export async function updateProvider(id: string, userId: string, input: UpdateProviderInput) {
	const data: Record<string, unknown> = {};
	if (input.name !== undefined) {
		if (!input.name.trim()) throw new ValidationError(t("backend.ai.providerNameIsRequired"));
		data.name = input.name.trim();
	}
	const newType = input.type === undefined ? undefined : resolveProviderType(input.type);
	if (newType) data.type = newType;
	if (input.apiKey !== undefined) {
		const key = input.apiKey.trim();
		if (!key) throw new ValidationError(t("backend.ai.apiKeyIsRequired"));
		data.apiKey = encrypt(key);
	}
	// An empty model is not a choice: switching the provider type cleared it and
	// every new conversation then failed with 400 (A7-06).
	if (input.defaultModel?.trim()) data.defaultModel = providerModelIdSchema.parse(input.defaultModel);
	if (input.availableModels !== undefined) {
		data.availableModels = JSON.stringify(providerModelListSchema.parse(input.availableModels.filter((model) => model.trim())));
	}
	if (input.isDefault !== undefined) data.isDefault = input.isDefault;
	if (input.enabled !== undefined) data.enabled = input.enabled;
	if (input.settings !== undefined) data.settings = input.settings;

	if (!Object.keys(data).length && input.baseUrl === undefined) return getProviderById(id, userId);

	// One transaction: an update that fails (unknown id, a name the user
	// already has) must not have cleared their default provider first.
	return withProviderNameCheck(() => prisma.$transaction(async (tx) => {
		if (input.isDefault === true) {
			await lockForTransaction(tx, "ai-provider-default", userId);
			await tx.aiProvider.updateMany({
				where: { isDefault: true, createdBy: userId, NOT: { id } },
				data: { isDefault: false },
			});
		}

		// The update must still see the endpoint we compared. Without the predicate
		// a concurrent rotation can pair a new key with a different origin.
		let endpointGuard = {};
		if (newType || input.baseUrl !== undefined || input.apiKey !== undefined) {
			const current = await tx.aiProvider.findFirst({
				where: { id, createdBy: userId }, select: { type: true, baseUrl: true, apiKey: true },
			});
			if (!current) throw new NotFoundError(t("backend.ai.providerNotFound"));
			const nextType = newType ?? current.type;
			const typeChanged = nextType !== current.type;
			// A key bound to the stored origin (no new base URL, no type switch to another default endpoint) must
			// name the endpoint the editor showed: without that precondition a concurrent edit could pair the new
			// key with a different origin. A model discovery in another tab can safely refresh the list meanwhile.
			if (input.apiKey !== undefined && input.baseUrl === undefined && !typeChanged && !input.expectedEndpoint) {
				throw new ConflictError(t("backend.ai.providerKeyForNewEndpoint"));
			}
			if (input.expectedEndpoint && (input.expectedEndpoint.type !== current.type || input.expectedEndpoint.baseUrl !== current.baseUrl)) {
				throw new ConflictError(t("backend.ai.providerKeyForNewEndpoint"));
			}
			requireModelForProviderType(input.defaultModel, nextType, current.type);
			const nextBaseUrl = normalizeProviderBaseUrl(input.baseUrl ?? (typeChanged ? undefined : current.baseUrl), nextType);
			if (!input.apiKey && (providerEndpointChanged(current, { type: nextType, baseUrl: nextBaseUrl }) || current.apiKey === "")) {
				if (!allowsKeylessProvider(nextBaseUrl, nextType)) throw new ValidationError(t("backend.ai.providerKeyForNewEndpoint"));
				data.apiKey = "";
			}
			data.baseUrl = nextBaseUrl;
			// The conditional write itself carries the precondition: the row must still have the endpoint the
			// editor saw (and the key that was read), or nothing is written.
			endpointGuard = input.expectedEndpoint
				? { type: input.expectedEndpoint.type, baseUrl: input.expectedEndpoint.baseUrl, apiKey: current.apiKey }
				: { type: current.type, baseUrl: current.baseUrl, apiKey: current.apiKey };
		}
		const updated = await tx.aiProvider.updateMany({
			where: { id, createdBy: userId, ...endpointGuard },
			data,
		});
		if (updated.count === 0) throw new NotFoundError(t("backend.ai.providerNotFound"));
		return tx.aiProvider.findUnique({ where: { id }, select: AI_PROVIDER_LIST_SELECT });
	}));
}

export async function deleteProvider(id: string, userId: string) {
	const deleted = await prisma.aiProvider.deleteMany({ where: { id, createdBy: userId } });
	if (deleted.count === 0) throw new NotFoundError(t("backend.ai.providerNotFound"));
}

/* ── Conversation CRUD ───────────────────────────────────────── */

function conversationOwnerWhere(session: TeamSession) {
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

async function withDisclosablePins<T extends { pinnedServerIds?: string[] | null }>(rows: T[], session: TeamSession): Promise<T[]> {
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
async function withAutomationCeiling<T extends { pinnedServerIds?: string[] | null }>(rows: T[]): Promise<Array<T & { automationCeiling: AiAutomationMode | null }>> {
	const cache = new Map<string, Promise<AiAutomationMode | null>>();
	return Promise.all(rows.map(async (row) => {
		const pins = row.pinnedServerIds ?? [];
		const key = [...pins].sort().join(",");
		if (!cache.has(key)) cache.set(key, pinnedAutomationCeiling(pins));
		return { ...row, automationCeiling: await cache.get(key)! };
	}));
}

/** Why a reply is withheld from the transcript (the page says so instead of showing an empty bubble). */
export type WithheldReason =
	/** A server this turn worked on has been deleted: what it returned can no longer be shown. */
	| "server_deleted"
	/** The viewer may no longer read something the reply was generated from (a server, a knowledge base, a listing). */
	| "access_changed"
	/** Written before sources were recorded with replies, and its sources cannot be established now. */
	| "legacy_unverifiable"
	/** The turn began before the messages loaded here. */
	| "history_window";

const REDACTED_TOOL_ARGUMENTS = JSON.stringify({ redacted: true });

/** Replace the arguments of each withheld call (id kept, so history still pairs call and reply). */
function projectToolCalls(raw: string, withheld: (callId: string) => boolean): string {
	let calls: unknown;
	try {
		calls = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (!Array.isArray(calls)) return raw;
	let changed = false;
	const projected = calls.map((call) => {
		if (!call || typeof call !== "object" || Array.isArray(call)) return call;
		const record = call as { id?: unknown; function?: Record<string, unknown> };
		if (typeof record.id !== "string" || !withheld(record.id)) return call;
		changed = true;
		return { ...record, function: { ...(record.function ?? {}), arguments: REDACTED_TOOL_ARGUMENTS } };
	});
	return changed ? JSON.stringify(projected) : raw;
}

async function validatePinnedServerIds(rawIds: string[] | undefined, session: TeamSession): Promise<string[] | undefined> {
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

async function assertRequestedAutomationModeAllowed(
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
	// Responses disclose only the pins the viewer may see (P2-9); the ceiling is resolved from the stored set.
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
	// A list item only displays its pins: the ones the viewer may no longer read are left out (P2-9).
	return withDisclosablePins(await withAutomationCeiling(Array.isArray(rows) ? rows : []), session);
}

export async function getConversationById(id: string, session: TeamSession, before?: { createdAt: Date; id: string },
	/** Internal-only original receipts, separate from the public card and tool projections. */
	replaySources?: Map<string, DisclosureActionRow>) {
	// Cap message payload size for long threads (chat path loads conversation often).
	const MESSAGE_TAKE = 500;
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
	type Binding = DisclosureActionRow & { toolCallId: string | null };
	const bindings = new Map<string, Binding>();
	for (const message of conv.messages) for (const action of message.hostedActions) bindings.set(action.id, { ...action, message });
	const toolBindings = new Map<string, string>();
	const missing = new Set<string>();
	for (const message of conv.messages) {
		if (message.role !== "tool") continue;
		let bindingId = message.id;
		// Current results use the action id as their primary key. Legacy approval
		// messages recorded it in the envelope; a provider toolCallId is not unique.
		if (!bindings.has(bindingId)) {
			try {
				const stored = JSON.parse(message.content);
				if (typeof stored?.actionId === "string") bindingId = stored.actionId;
			} catch { /* no legacy binding */ }
		}
		toolBindings.set(message.id, bindingId);
		if (!bindings.has(bindingId)) missing.add(bindingId);
	}
	// Each reply records the sources it was generated from (P1-7); legacy replies recorded none.
	const envelopes = new Map<string, DisclosureDependencies | null>();
	for (const message of conv.messages) {
		if (message.role !== "assistant") continue;
		const deps = decodeAssistantDisclosure(message.imageUrls);
		envelopes.set(message.id, deps);
		for (const actionId of deps?.actions ?? []) if (!bindings.has(actionId)) missing.add(actionId);
	}
	if (missing.size) {
		// The card's assistant message (or a reply's source) can fall outside this 500-message page.
		const rows = await prisma.aiHostedAction.findMany({ where: { conversationId: id, id: { in: [...missing] } },
			select: DISCLOSURE_ACTION_SELECT });
		for (const row of Array.isArray(rows) ? rows : []) bindings.set(row.id, row);
	}
	type ParsedUnboundToolError =
		| { kind: "nonDisclosing" }
		| { kind: "disclosedServers"; servers: DisclosedServerDependency[] };
	const parseUnboundToolError = (content: string): ParsedUnboundToolError | null => {
		try {
			const parsed: unknown = JSON.parse(content);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			const record = parsed as Record<string, unknown>;
			if (record.success !== false || record.data !== null || typeof record.error !== "string") return null;
			const keys = Object.keys(record);
			if (
				record.nonDisclosing === true &&
				keys.length === 4 &&
				keys.every((key) => key === "success" || key === "data" || key === "error" || key === "nonDisclosing")
			) {
				return { kind: "nonDisclosing" };
			}
			if (
				Array.isArray(record.disclosedServers) &&
				record.disclosedServers.length > 0 &&
				keys.length === 4 &&
				keys.every((key) => key === "success" || key === "data" || key === "error" || key === "disclosedServers")
			) {
				const servers: DisclosedServerDependency[] = [];
				for (const item of record.disclosedServers) {
					if (!item || typeof item !== "object" || Array.isArray(item)) return null;
					const entry = item as Record<string, unknown>;
					const entryKeys = Object.keys(entry);
					const capability = entry.capability === undefined ? "read" : entry.capability;
					if (
						!(entryKeys.length === 2 || (entryKeys.length === 3 && Object.hasOwn(entry, "capability"))) ||
						typeof entry.id !== "string" ||
						!entry.id.trim() ||
						!(entry.teamId === null || typeof entry.teamId === "string") ||
						(capability !== "read" && capability !== "connect")
					) {
						return null;
					}
					servers.push({ id: entry.id, teamId: entry.teamId, capability });
				}
				return { kind: "disclosedServers", servers };
			}
			return null;
		} catch {
			return null;
		}
	};
	const chronological = [...conv.messages].reverse();
	// A legacy reply after a withheld source cannot prove it does not quote it: withhold it (P1-7). When this page
	// does not start at the beginning of the conversation, the sources before it decide where that begins.
	const pageIsPartial = Boolean(before) || conv.messages.length === MESSAGE_TAKE;
	const hasLegacyReply = chronological.some((message) => message.role === "assistant" && !envelopes.get(message.id));
	let priorActions: Binding[] = [];
	let priorToolErrors: Array<{ id: string; content: string }> = [];
	const first = chronological[0];
	if (pageIsPartial && hasLegacyReply && first) {
		const priorWhere = { conversationId: id, OR: [{ createdAt: { lt: first.createdAt } }, { createdAt: first.createdAt, id: { lt: first.id } }] };
		const actionRows = await prisma.aiHostedAction.findMany({ where: priorWhere, select: DISCLOSURE_ACTION_SELECT });
		priorActions = Array.isArray(actionRows) ? actionRows : [];
		const errorRows = typeof prisma.aiMessage?.findMany === "function"
			? await prisma.aiMessage.findMany({
				where: { ...priorWhere, role: "tool", id: { notIn: priorActions.map((action) => action.id) }, NOT: { content: { contains: "\"actionId\"" } } },
				select: { id: true, content: true },
			})
			: [];
		priorToolErrors = Array.isArray(errorRows) ? errorRows : [];
	}
	const allServerIds = new Set<string>();
	for (const action of [...bindings.values(), ...priorActions]) for (const sid of collectHostedActionServerIds(action)) allServerIds.add(sid);
	const unboundToolErrors = new Map<string, ParsedUnboundToolError>();
	for (const message of conv.messages) {
		if (message.role !== "tool") continue;
		if (bindings.has(toolBindings.get(message.id) ?? "")) continue;
		const parsedError = parseUnboundToolError(message.content);
		if (!parsedError) continue;
		unboundToolErrors.set(message.id, parsedError);
		if (parsedError.kind === "disclosedServers") {
			for (const server of parsedError.servers) allServerIds.add(server.id);
		}
	}
	const priorErrors = priorToolErrors.map((message) => parseUnboundToolError(message.content));
	for (const parsedError of priorErrors) if (parsedError?.kind === "disclosedServers") for (const server of parsedError.servers) allServerIds.add(server.id);
	for (const deps of envelopes.values()) for (const server of deps?.servers ?? []) allServerIds.add(server.id);
	// One action-aware predicate (P1-5): command output, previews and targets need read AND connect.
	const grants = await loadServerDisclosureGrants(session, allServerIds);
	const canReadServers = sessionHasPermission(session, "server:read");
	// Servers that are gone altogether (not merely out of the viewer's reach): what ran on them stays withheld, but
	// it no longer withholds the replies of every later turn.
	const unreadableServerIds = [...allServerIds].filter((serverId) => !grants.read.has(serverId));
	const deletedServers = unreadableServerIds.length
		? await loadDeletedServerIds(unreadableServerIds).catch(() => new Set<string>())
		: new Set<string>();
	const knowledgeIds = new Set<string>();
	for (const action of [...bindings.values(), ...priorActions]) for (const kb of knowledgeBasesOfAction(action) ?? []) knowledgeIds.add(kb);
	// Legacy tool rows may be the only surviving copy of the hits. Never infer provenance from an empty action result.
	const toolKnowledge = new Map<string, string[] | null>();
	for (const message of conv.messages) {
		if (message.role !== "tool" || bindings.get(toolBindings.get(message.id) ?? "")?.actionType !== "search_knowledge") continue;
		const bases = knowledgeBasesOfAction({ actionType: "search_knowledge", result: message.content });
		toolKnowledge.set(message.id, bases);
		for (const kb of bases ?? []) knowledgeIds.add(kb);
	}
	for (const deps of envelopes.values()) for (const kb of deps?.knowledgeBases ?? []) knowledgeIds.add(kb);
	const rows = [...bindings.values(), ...priorActions];
	const [visibleKnowledge, origins] = await Promise.all([loadVisibleKnowledgeBases(session, knowledgeIds),
		evaluateDisclosureDependencies(session, rows.map(cardSourceDependencies), prisma, bindings)]);
	const hiddenOrigins = new Set(rows.filter((_, i) => !origins[i]).map(row => row.id));
	for (const [id, action] of bindings) replaySources?.set(id, action);
	function visibility(action: Binding) {
		const disclosure = actionDisclosure(session, grants, action);
		if (hiddenOrigins.has(action.id)) return { visible: new Set<string>(), allowed: false, allVisible: false, sourceHidden: true };
		return disclosure;
	}
	const serverDependencyOk = (server: DisclosedServerDependency) =>
		deletedServers.has(server.id) || (canReadServers && serverDependencyVisible(grants, server));
	const safeError = (parsedError: ParsedUnboundToolError | null | undefined) => parsedError?.kind === "nonDisclosing" || (
		parsedError?.kind === "disclosedServers" && parsedError.servers.every(serverDependencyOk)
	);
	/** Withheld only because a server it names was deleted (its origin and everything else still checks out). */
	const lostToDeletion = (action: Binding) => !hiddenOrigins.has(action.id) &&
		listingFieldsStillVisible(action, session) && sourceOnlyLostToDeletion(session, grants, action, deletedServers);
	const actionDependencyVisible = (deps: DisclosureDependencies, actionId: string) => {
		const action = bindings.get(actionId);
		return Boolean(action && visibility(action).allVisible && (deps.projectedListings?.includes(actionId) || listingFieldsStillVisible(action, session)));
	};
	/**
	 * `turnActions`: the actions of the reply's own turn. Those must be visible as they are; a source of an EARLIER
	 * turn that is withheld only because its server was deleted no longer withholds the reply (a deleted server
	 * used to blank every later reply of the conversation, for good).
	 */
	const dependenciesVisible = (deps: DisclosureDependencies, turnActions: ReadonlySet<string>) => !deps.unbounded && listingBodiesVisible(deps, session) &&
		deps.actions.every((actionId) => {
			if (actionDependencyVisible(deps, actionId)) return true;
			const action = bindings.get(actionId);
			return Boolean(action && !turnActions.has(actionId) && lostToDeletion(action));
		}) &&
		deps.servers.every(serverDependencyOk) &&
		deps.knowledgeBases.every((kb) => visibleKnowledge.has(kb));
	/** A reply's recorded sources fail only for a deleted server (the placeholder then says so). */
	const failsForDeletion = (deps: DisclosureDependencies) => !deps.unbounded &&
		deps.knowledgeBases.every((kb) => visibleKnowledge.has(kb)) && deps.servers.every(serverDependencyOk) &&
		deps.actions.every((actionId) => {
			if (actionDependencyVisible(deps, actionId)) return true;
			const action = bindings.get(actionId);
			return Boolean(action && lostToDeletion(action));
		});
	/**
	 * A reply written before sources were recorded with replies could quote what automatic retrieval put in front of
	 * its question. That came from the knowledge bases of the conversation's customer: while the viewer (the
	 * conversation's owner) can still read every one of them, such a reply is shown. It used to be withheld for good.
	 */
	let legacyKnowledgeReadable = false;
	if (hasLegacyReply && sessionHasPermission(session, "ai:chat") && typeof prisma.knowledgeBase?.count === "function") {
		const customerBases = { ...(conv.teamId ? { teamId: conv.teamId } : {}), team: { deletedAt: null } };
		const [total, readable] = await Promise.all([
			prisma.knowledgeBase.count({ where: customerBases }),
			prisma.knowledgeBase.count({ where: { AND: [customerBases, teamWhere(session)] } }),
		]).catch(() => [1, 0]);
		legacyKnowledgeReadable = total === readable;
	}
	// Sources before this page that are withheld now: every legacy reply after them is withheld too (a source lost
	// only to the deletion of its server does not count).
	let withheldSource = priorActions.some((action) => (!visibility(action).allVisible || !listingFieldsStillVisible(action, session)) && !lostToDeletion(action)) || priorErrors.some((parsedError) => !safeError(parsedError));
	// First pass: which replies and tool results are withheld. A page can begin after a tool reply. Without the
	// beginning of that turn we cannot prove that a generated follow-up (including another tool call) is independent.
	let withheldInTurn = conv.messages.length === MESSAGE_TAKE;
	let withheldCall = withheldInTurn;
	// Tool results redacted in the transcript, and those among them that withhold what depends on them (a safe,
	// non-disclosing error stays redacted but withholds nothing).
	const hiddenTools = new Set<string>();
	const withheldTools = new Set<string>();
	const hiddenAssistants = new Map<string, WithheldReason>();
	// Why the rest of the current turn is withheld, and the actions the turn has made so far.
	let turnReason: WithheldReason = "history_window";
	const turnActions = new Set<string>();
	for (const message of chronological) {
		if (message.role === "user") {
			withheldInTurn = withheldCall = false;
			turnActions.clear();
		}
		if (message.role === "assistant") {
			withheldCall = withheldInTurn;
			const deps = envelopes.get(message.id);
			let reason: WithheldReason | null = null;
			if (withheldInTurn) reason = turnReason;
			else if (deps) reason = dependenciesVisible(deps, turnActions) ? null : failsForDeletion(deps) ? "server_deleted" : "access_changed";
			else if (withheldSource) reason = "access_changed";
			// Pre-envelope generated prose could quote automatic retrieval without a hosted search or citation.
			else if (legacyAssistantCouldQuote(message) && !legacyKnowledgeReadable) reason = "legacy_unverifiable";
			if (reason) {
				hiddenAssistants.set(message.id, reason);
				withheldCall = true;
				if (!withheldInTurn) turnReason = reason;
			}
			for (const action of message.hostedActions) turnActions.add(action.id);
			continue;
		}
		if (message.role !== "tool") continue;
		const action = bindings.get(toolBindings.get(message.id) ?? "");
		const unboundError = !withheldCall && !action ? unboundToolErrors.get(message.id) : undefined;
		// Withheld for the viewer's grants (or an unprovable binding), as opposed to only following a withheld call.
		const accessHidden = !action || action.toolCallId !== message.toolCallId || !visibility(action).allVisible ||
			(toolKnowledge.has(message.id) && !toolKnowledge.get(message.id)?.every(kb => visibleKnowledge.has(kb)));
		const hideTool = withheldCall || accessHidden;
		// Hidden for nothing but the deletion of its server: the turn stays withheld, later turns are not tainted.
		const deletionOnly = Boolean(action && action.toolCallId === message.toolCallId && lostToDeletion(action) &&
			(!toolKnowledge.has(message.id) || toolKnowledge.get(message.id)?.every(kb => visibleKnowledge.has(kb))));
		if (action) turnActions.add(action.id);
		if (hideTool) hiddenTools.add(message.id);
		if (hideTool && !safeError(unboundError)) {
			withheldTools.add(message.id);
			if (!withheldInTurn) turnReason = deletionOnly ? "server_deleted" : "access_changed";
			withheldInTurn = true;
		}
		if (accessHidden && !deletionOnly && !safeError(action ? undefined : unboundToolErrors.get(message.id))) withheldSource = true;
		if (action && !listingFieldsStillVisible(action, session)) withheldSource = true;
	}
	// The pins the viewer may still see (P2-9); the stored set keeps scoping execution.
	const disclosedPinnedServerIds = await disclosablePinnedServerIds(conv.pinnedServerIds ?? [], session);
	return {
		...conv,
		disclosedPinnedServerIds,
		automationCeiling: await pinnedAutomationCeiling(conv.pinnedServerIds ?? []),
		messages: chronological.map((message, index) => {
			const hideTool = message.role === "tool" && hiddenTools.has(message.id);
			const hideAssistant = message.role === "assistant" && hiddenAssistants.has(message.id);
			const boundAction = message.role === "tool" && !hideTool ? bindings.get(toolBindings.get(message.id) ?? "") : undefined;
			// A call whose action or reply is withheld keeps its id (history pairing) but not its arguments (P2-2):
			// its action is bound by this assistant message and the call id, never by the call id alone.
			let toolCalls = message.toolCalls;
			if (message.role === "assistant" && !hideAssistant) {
				const replies = new Map<string, string>();
				for (let j = index + 1; chronological[j]?.role === "tool"; j += 1) {
					const reply = chronological[j]!;
					if (reply.toolCallId && !replies.has(reply.toolCallId)) replies.set(reply.toolCallId, reply.id);
				}
				toolCalls = projectToolCalls(message.toolCalls, (callId) => {
					const bound = message.hostedActions.find((action) => action.toolCallId === callId);
					if (bound) return !visibility(bound).allVisible;
					const replyId = replies.get(callId);
					return Boolean(replyId && withheldTools.has(replyId));
				});
			}
			return {
				...message,
				replayActionType: boundAction?.actionType,
				replayKnowledgeBases: boundAction ? toolKnowledge.get(message.id) ?? [] : [],
				...(hideTool ? { content: JSON.stringify({ redacted: true, data: null }) } : {}),
				...(boundAction ? { content: reprojectStoredQueryResult(boundAction.actionType, message.content, session) ?? message.content } : {}),
				// A withheld reply says that it is withheld, and why: an empty bubble with a Copy button explained nothing.
				...(hideAssistant
					? { content: "", reasoningContent: null, toolCalls: "[]", withheld: true as const, withheldReason: hiddenAssistants.get(message.id) ?? "access_changed" }
					: { toolCalls }),
				// The marker of an aborted stream: the page continues from the turn before it.
				...(isInterruptedMarkerMessage(message) ? { interrupted: true as const } : {}),
				hostedActions: hideAssistant ? [] : message.hostedActions.map((action) => {
					const { visible, allowed, allVisible, sourceHidden } = visibility(action);
					const nextAction = allVisible
						? { ...action, result: reprojectStoredQueryResult(action.actionType, action.result, session) ?? null }
						: { ...action, ...(sourceHidden && { commandRequestId: null }), errorMessage: null, result: allowed ? sanitizeStoredActionResult(action.result, visible, action.actionType, { allVisible: false }) : null };
					return sanitizeHostedActionForVisibleServers(nextAction, visible, allowed);
				}),
			};
		}),
	};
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
	// The response discloses only the pins the viewer may still see (P2-9); the stored set is unchanged.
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
