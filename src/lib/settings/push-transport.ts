/**
 * Messages to WeChat and QQ.
 *
 * WeChat offers no interface to a person's own account: a service the person follows there passes the message on
 * (Server酱, PushPlus), or the robot of a WeCom group does. QQ takes it from an official bot (https://q.qq.com), which
 * knows a person by the openid that person has for this bot.
 */
import { createHash } from "node:crypto";

import { readResponseTextLimited } from "@/lib/http/response-body";
import { timeDelivery } from "@/lib/logging/runtime-metrics";
import { isRecord } from "@/lib/type-guards";
import type { WeChatService } from "./channel-values";

export type PushMessage = {
	title: string;
	text: string;
	/** The page to open; a service that refuses addresses gets the message without it. */
	link?: string;
};

type Answer = Record<string, unknown>;

const TIMEOUT_MS = 15_000;
const ANSWER_MAX_BYTES = 64 * 1024;

export async function requestJson(url: string, init: RequestInit = {}): Promise<{ status: number; ok: boolean; answer: Answer }> {
	const response = await fetch(url, { redirect: "error", ...init, signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
	const text = await readResponseTextLimited(response, ANSWER_MAX_BYTES).catch(() => "");
	let answer: unknown = null;
	try {
		answer = JSON.parse(text);
	} catch { /* An answer that is no JSON says nothing: the status is reported instead. */ }
	return { status: response.status, ok: response.ok, answer: isRecord(answer) ? answer : {} };
}

const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
	requestJson(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** What a service said, from the first of its fields that says anything. */
function said(answer: Answer, status: number, ...fields: string[]): string {
	const words = fields.map((field) => answer[field]).filter((value): value is string => typeof value === "string" && value.trim() !== "");
	return [...new Set(words)].join(": ") || `HTTP ${status}`;
}

const oneLine = (text: string, max: number) => [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("");

/* ── WeChat ───────────────────────────────────────────────── */

const WECHAT: Record<WeChatService, {
	name: string;
	request(key: string, message: PushMessage): { url: string; body: unknown };
	/** The answer's field and value that mean the message was taken. */
	taken: [field: string, value: number];
	/** Where it says why not. */
	reason: string[];
}> = {
	serverchan: {
		name: "Server酱",
		request(key, { title, text, link }) {
			// A key of Server酱³ names its account, and that account has a host of its own.
			const account = /^sctp(\d+)t/i.exec(key)?.[1];
			return {
				url: account ? `https://${account}.push.ft07.com/send/${key}.send` : `https://sctapi.ftqq.com/${key}.send`,
				// Markdown: a line of its own takes an empty one before it.
				body: { title: oneLine(title, 32), desp: [title, text, link].filter(Boolean).join("\n").replace(/\n+/g, "\n\n") },
			};
		},
		taken: ["code", 0],
		reason: ["message", "error"],
	},
	pushplus: {
		name: "PushPlus",
		request: (token, { title, text, link }) => ({
			url: "https://www.pushplus.plus/send",
			body: { token, title: oneLine(title, 100), content: [text, link].filter(Boolean).join("\n"), template: "txt", channel: "wechat" },
		}),
		taken: ["code", 200],
		reason: ["msg", "data"],
	},
	wecom: {
		name: "WeCom",
		request: (key, { title, text, link }) => ({
			url: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`,
			// 2,048 bytes at most, and a Chinese character takes three.
			body: { msgtype: "text", text: { content: [...[title, text, link].filter(Boolean).join("\n")].slice(0, 680).join("") } },
		}),
		taken: ["errcode", 0],
		reason: ["errmsg"],
	},
};

export const weChatServiceName = (service: WeChatService) => WECHAT[service].name;

export async function sendWeChatMessage(service: WeChatService, key: string, message: PushMessage): Promise<void> {
	await timeDelivery("wechat", async () => {
		const { name, request, taken: [field, value], reason } = WECHAT[service];
		const { url, body } = request(encodeURIComponent(key), message);
		const { status, answer } = await postJson(url, body);
		if (answer[field] !== value) throw new Error(`${name}: ${said(answer, status, ...reason)}`);
	});
}

/* ── QQ ───────────────────────────────────────────────────── */

export type QqBot = { appId: string; appSecret: string };

export const QQ_API = "https://api.bot.qq.com";

/** A token lives for two hours, and asking again before its end returns the same one. */
const tokens = new Map<string, { value: string; until: number }>();
const botKey = (bot: QqBot) => createHash("sha256").update(`${bot.appId}\n${bot.appSecret}`).digest("hex");

export async function qqAuthorization(bot: QqBot): Promise<string> {
	const known = tokens.get(botKey(bot));
	if (known && known.until > Date.now()) return known.value;
	const { status, answer } = await postJson(`${QQ_API}/app/getAppAccessToken`, { appId: bot.appId, clientSecret: bot.appSecret });
	if (typeof answer.access_token !== "string") throw new Error(`QQ: ${said(answer, status, "message")}`);
	const value = `QQBot ${answer.access_token}`;
	tokens.set(botKey(bot), { value, until: Date.now() + (Number(answer.expires_in) || 0) * 1_000 - 120_000 });
	return value;
}

export async function sendQqMessage(bot: QqBot, openId: string, { title, text, link }: PushMessage): Promise<void> {
	await timeDelivery("qq", async () => {
		const headers = { Authorization: await qqAuthorization(bot) };
		const send = async (lines: Array<string | undefined>) => {
			const { status, ok, answer } = await postJson(`${QQ_API}/v2/users/${encodeURIComponent(openId)}/messages`, { content: lines.filter(Boolean).join("\n"), msg_type: 0 }, headers);
			if (status === 401) tokens.delete(botKey(bot));
			return ok && !answer.err_code ? null : `${said(answer, status, "message")}${answer.err_code ? ` (${String(answer.err_code)})` : ""}`;
		};
		let refusal = await send([title, text, link]);
		// A bot may only send addresses that were registered for it. The message matters more than the link in it.
		if (refusal && link) refusal = await send([title, text]);
		if (refusal) throw new Error(`QQ: ${refusal}`);
	});
}
