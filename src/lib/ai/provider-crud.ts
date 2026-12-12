import { isUniqueViolation, prisma } from "@/lib/db";
import { encrypt, decrypt, isEncrypted } from "@/lib/crypto/service";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { localizeSchemaMessage } from "@/lib/i18n/schema-copy";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { getAiProviderListLimit } from "@/lib/settings/runtime";
import { normalizePublicHttpUrl } from "@/lib/storage/direct-access-url";
import { isLinkLocalAddress } from "@/lib/security/pinned-fetch";
import { aiProviderTypeSchema, providerModelIdSchema, providerModelListSchema, type AiProviderType } from "./schema";
import { checkProviderTransport, allowsKeylessProvider, resolveDefaultProviderBaseUrl, isListedPrivateProviderHost, providerApiRoot } from "./provider-http";
import { providerEndpointChanged, requiresExplicitDefaultModel } from "./provider-endpoint";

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
	// every new conversation then failed with 400.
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
