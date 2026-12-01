import { ValidationError } from "@/lib/errors";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { timeDelivery } from "@/lib/monitoring/runtime-metrics";
import { getAllSettings } from "@/lib/settings/service";
import { t } from "@/lib/i18n/service-translations";

const TELEGRAM_RESPONSE_MAX_BYTES = 64 * 1024;

/* ── Types ────────────────────────────────────────────────── */

export type TelegramConfig = {
	enabled: boolean;
	botToken: string;
	chatIds: string[];
};

export type TelegramMessageInput = {
	title: string;
	message: string;
	contextLines?: string[];
};

export type TelegramDeliveryResult = {
	chatId: string;
	messageId?: number;
};

export type TelegramBatchDeliveryResult = {
	accepted: TelegramDeliveryResult[];
	rejected: { chatId: string; reason: string }[];
};

/* ── Helpers ──────────────────────────────────────────────── */

function isTruthySetting(value: string | undefined) {
	return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

export function parseAlertTelegramChatIds(value: string | undefined | null): string[] {
	return String(value ?? "")
		.split(/[\n,;，；]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

export function buildAlertTelegramBody(input: TelegramMessageInput): string {
	const title = input.title?.trim() ?? "";
	const message = input.message?.trim() ?? "";
	const context = (input.contextLines ?? []).filter(Boolean);
	const head =
		title && message && title !== message
			? [title, message]
			: [title || message].filter(Boolean);
	if (context.length === 0) return head.join("\n");
	return [...head, "", ...context].join("\n");
}

export async function getTelegramConfig(): Promise<TelegramConfig> {
	const settings = await getAllSettings();
	return {
		enabled: isTruthySetting(settings["telegram.enabled"]),
		botToken: settings["telegram.botToken"]?.trim() ?? "",
		chatIds: parseAlertTelegramChatIds(settings["telegram.chatId"]),
	};
}

export function assertTelegramReady(config: TelegramConfig) {
	if (!config.enabled) throw new ValidationError(t("backend.notification.telegramChannelNotEnabled"));
	if (!config.botToken) throw new ValidationError(t("backend.notification.telegramBotTokenNotConfigured"));
	if (config.chatIds.length === 0) throw new ValidationError(t("backend.notification.telegramChatIdNotConfigured"));
}

/* ── Network adapter (overridable for tests) ──────────────── */

export type TelegramFetch = typeof fetch;

let fetchImpl: TelegramFetch = (...args) => fetch(...args);

export function __setTelegramFetch(impl: TelegramFetch | null) {
	fetchImpl = impl ?? ((...args) => fetch(...args));
}

/* ── Single sendMessage (low-level) ───────────────────────── */

type TelegramApiResponse = {
	ok: boolean;
	result?: { message_id?: number; chat?: { id?: number | string } };
	description?: string;
	error_code?: number;
};

export const TELEGRAM_BOT_TOKEN_PATTERN = /^[A-Za-z0-9:_-]{1,512}$/;

export function isValidTelegramBotToken(token: string): boolean {
	return TELEGRAM_BOT_TOKEN_PATTERN.test(token.trim());
}

export async function sendTelegramMessage(
	chatId: string,
	text: string,
	options: { botToken: string; parseMode?: "HTML" | "MarkdownV2" },
	fetcher: TelegramFetch = fetchImpl,
): Promise<TelegramDeliveryResult> {
	return timeDelivery("telegram", async () => {
		const token = options.botToken.trim();
		if (!isValidTelegramBotToken(token)) {
			throw new ValidationError(t("backend.notification.telegramBotTokenNotConfigured"));
		}
		const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
		const response = await fetcher(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chat_id: chatId,
				text,
				disable_web_page_preview: true,
				...(options.parseMode ? { parse_mode: options.parseMode } : {}),
			}),
			redirect: "error",
			signal: AbortSignal.timeout(15_000),
		});

		let parsedBody: TelegramApiResponse | null = null;
		if (response.body && response.headers) {
			const rawText = await readResponseTextLimited(response, TELEGRAM_RESPONSE_MAX_BYTES).catch(() => "");
			if (rawText) {
				try {
					parsedBody = JSON.parse(rawText) as TelegramApiResponse;
				} catch {
					parsedBody = null;
				}
			}
		} else if (typeof response.json === "function") {
			try {
				parsedBody = (await response.json()) as TelegramApiResponse;
			} catch {
				parsedBody = null;
			}
		}

		if (!response.ok) {
			const description = parsedBody?.description || `HTTP ${response.status}`;
			throw new Error(`Telegram API error: ${description}`);
		}

		if (!parsedBody || !parsedBody.ok) {
			throw new Error(`Telegram API error: ${parsedBody?.description ?? "unknown error"}`);
		}

		return {
			chatId,
			messageId: parsedBody.result?.message_id,
		};
	});
}

/* ── High-level: send to all configured chat IDs ──────────── */

export async function sendAlertTelegram(
	input: TelegramMessageInput,
): Promise<TelegramBatchDeliveryResult> {
	const config = await getTelegramConfig();
	assertTelegramReady(config);

	const text = buildAlertTelegramBody(input);
	const accepted: TelegramDeliveryResult[] = [];
	const rejected: { chatId: string; reason: string }[] = [];

	// Best-effort fan-out: each chat_id is independent. 单个 chat 失败不影响其它 chat.
	await Promise.allSettled(
		config.chatIds.map(async (chatId) => {
			try {
				const result = await sendTelegramMessage(chatId, text, { botToken: config.botToken });
				accepted.push(result);
			} catch (error) {
				rejected.push({ chatId, reason: error instanceof Error ? error.message : String(error) });
			}
		}),
	);

	return { accepted, rejected };
}
