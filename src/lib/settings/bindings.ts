import type { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { normalizeOffsiteEndpoint } from "./offsite-endpoint";
import { OFFSITE_SETTING_KEYS, parseConfigFromMap } from "./offsite-schema";
import { isSensitiveKey, isValidSettingKey, SETTING_DEFAULTS, type SettingKey } from "./schema";
import { openSettingSecret, repeatsStoredSecret } from "./secrets";
import { TURNSTILE_KEYS } from "./turnstile";

const bindings: Array<{ endpoints: SettingKey[]; secrets: SettingKey[] }> = [
	{ endpoints: ["smtp.host", "smtp.user", "smtp.port", "smtp.requireTls"], secrets: ["smtp.pass"] },
	// Another service, or another bot, takes a key of its own; this one's stays with it.
	{ endpoints: ["wechat.service"], secrets: ["wechat.key"] },
	{ endpoints: ["qq.appId"], secrets: ["qq.appSecret"] },
	{ endpoints: ["offsite.endpoint", "offsite.provider", "offsite.bucket"], secrets: ["offsite.accessKeyId", "offsite.secretAccessKey"] },
];

/** What a channel cannot do without once it is switched on, and what the refusal says. */
const CHANNEL_NEEDS: ReadonlyArray<readonly [enabled: SettingKey, needs: ReadonlyArray<readonly [key: SettingKey, reason: string]>]> = [
	["telegram.enabled", [["telegram.chatId", "backend.settings.telegramChatIdRequired"]]],
	["wechat.enabled", [["wechat.key", "backend.settings.wechatKeyRequired"]]],
	["qq.enabled", [["qq.appId", "backend.settings.qqBotRequired"], ["qq.appSecret", "backend.settings.qqBotRequired"], ["qq.openId", "backend.settings.qqOpenIdRequired"]]],
];

// A table lock also covers absent keys. Taking it before a serializable
// import's first SELECT ensures the merged view includes the previous writer.
export function lockSettingBindings(tx: Pick<Prisma.TransactionClient, "$executeRaw">) {
	return tx.$executeRaw`LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE`;
}

export async function readSettingValues(db: Pick<Prisma.TransactionClient, "setting">, keys: Iterable<string>) {
	const rows = await db.setting.findMany({ where: { key: { in: [...keys] } }, select: { key: true, value: true } });
	return new Map(rows.map((row) => [row.key, row.value]));
}

export function relatedSettingKeys(keys: Iterable<string>): Set<string> {
	const result = new Set<string>();
	for (const key of keys) {
		if (TURNSTILE_KEYS.includes(key)) for (const field of TURNSTILE_KEYS) result.add(field);
		if (key.startsWith("offsite.")) for (const field of OFFSITE_SETTING_KEYS) result.add(field);
		for (const [enabled, needs] of CHANNEL_NEEDS) {
			const group: string[] = [enabled, ...needs.map(([need]) => need)];
			if (group.includes(key)) for (const field of group) result.add(field);
		}
		if (!isValidSettingKey(key)) continue;
		for (const { endpoints, secrets } of bindings) {
			if (endpoints.includes(key) || secrets.includes(key)) {
				for (const field of [...endpoints, ...secrets]) result.add(field);
			}
		}
	}
	return result;
}

/** An invalid historical endpoint is never reflected to the settings forms. */
export function publicOffsiteEndpoint(value: string): string {
	try {
		const url = new URL(value);
		url.username = "";
		url.password = "";
		return normalizeOffsiteEndpoint(url.toString());
	} catch {
		return "";
	}
}

function invalidBinding(field: string, reason: string) {
	return new ValidationError(t(reason, { key: field }), { field, reason });
}

export function validateSettingBindings(current: Map<string, string>, writes: Map<string, string>) {
	const previousValue = (key: SettingKey) => current.get(key) ?? SETTING_DEFAULTS[key];
	const effective = (key: SettingKey) => writes.get(key) ?? previousValue(key);
	if ([...writes.keys()].some((key) => key.startsWith("offsite."))) {
		let field = "offsite.endpoint";
		try {
			const config = parseConfigFromMap(Object.fromEntries(OFFSITE_SETTING_KEYS.filter((k) => !isSensitiveKey(k))
				.map((k) => [k, writes.get(k) ?? current.get(k)]).filter(([, v]) => v !== undefined)));
			if (config.endpoint) {
				normalizeOffsiteEndpoint(config.endpoint);
				const url = new URL(config.endpoint);
				if (url.search || url.hash) throw new Error();
			}
			if (config.enabled && !config.pathPrefix) { field = "offsite.pathPrefix"; throw new Error(); }
		} catch (error) {
			if (error instanceof ZodError) field = "offsite." + String(error.issues[0]?.path[0] ?? "");
			throw invalidBinding(field, "backend.settings.invalidValue");
		}
	}
	for (const { endpoints, secrets } of bindings) {
		if (!endpoints.some((k) => writes.has(k) && effective(k) !== previousValue(k))) continue;
		for (const key of secrets) {
			const stored = current.get(key);
			const typed = writes.get(key);
			if (!stored || typed === "") continue;
			// A stored secret the write keeps or hands back would go to the new endpoint; one that opens to nothing is none.
			const kept = typed === undefined ? openSettingSecret(key, stored) !== "" : repeatsStoredSecret(key, stored, typed);
			if (kept) throw invalidBinding(key, "backend.settings.importCredentialRequired");
		}
	}
	for (const [enabled, needs] of CHANNEL_NEEDS) {
		if (effective(enabled) !== "true" || ![enabled, ...needs.map(([need]) => need)].some((key) => writes.has(key))) continue;
		const missing = needs.find(([key]) => !effective(key).trim());
		if (missing) throw invalidBinding(...missing);
	}
}
