import nodemailer from "nodemailer";

import { ValidationError } from "@/lib/errors";
import { timeDelivery } from "@/lib/logging/runtime-metrics";
import { t } from "@/lib/i18n/service-translations";

export type EmailDeliveryInput = {
	to: string | string[];
	subject: string;
	text: string;
	html?: string;
};

export type SmtpConfig = {
	enabled: boolean;
	host: string;
	port: number;
	user: string;
	pass: string;
	from: string;
	/** Refuse to send without STARTTLS on ports other than 465 (setting "smtp.requireTls"). */
	requireTls?: boolean;
};

export type EmailDeliveryResult = {
	accepted: string[];
	rejected: string[];
	messageId?: string;
};

function normalizeRecipients(to: string | string[]) {
	return (Array.isArray(to) ? to : [to])
		.map((recipient) => recipient.trim())
		.filter(Boolean);
}

export function assertSmtpReady(config: SmtpConfig) {
	if (!config.enabled) throw new ValidationError(t("backend.notification.smtpChannelIsNotEnabled"));
	if (!config.host) throw new ValidationError(t("backend.notification.smtpHostIsNotConfigured"));
	if (!config.from) throw new ValidationError(t("backend.notification.smtpSenderIsNotConfigured"));
}

export async function sendSmtpEmail(
	input: EmailDeliveryInput,
	source: SmtpConfig | (() => Promise<SmtpConfig>),
): Promise<EmailDeliveryResult> {
	return timeDelivery("email", async () => {
		const config = typeof source === "function" ? await source() : source;
		assertSmtpReady(config);

		const recipients = normalizeRecipients(input.to);
		if (recipients.length === 0) throw new ValidationError(t("backend.notification.emailRecipientsAreNotConfigured"));

		const transporter = nodemailer.createTransport({
			host: config.host,
			port: config.port,
			secure: config.port === 465,
			// Other ports use STARTTLS when the server offers it. "Require encryption" refuses to send in the clear;
			// off by default, since an internal relay without STARTTLS would otherwise stop delivering alerts.
			requireTLS: config.port !== 465 && Boolean(config.requireTls),
			auth: config.user || config.pass ? { user: config.user, pass: config.pass } : undefined,
			connectionTimeout: 10_000,
			greetingTimeout: 10_000,
			socketTimeout: 30_000,
		});
		const result = await transporter.sendMail({
			from: config.from,
			to: recipients,
			subject: input.subject,
			text: input.text,
			html: input.html,
		});

		return {
			accepted: (result.accepted ?? []).map(String),
			rejected: (result.rejected ?? []).map(String),
			messageId: result.messageId,
		};
	});
}
