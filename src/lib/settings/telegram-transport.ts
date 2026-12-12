import { ValidationError } from "@/lib/errors";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { timeDelivery } from "@/lib/logging/runtime-metrics";
import { t } from "@/lib/i18n/service-translations";

const TELEGRAM_RESPONSE_MAX_BYTES = 64 * 1024;

export type TelegramDeliveryResult = {
	chatId: string;
	messageId?: number;
};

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
