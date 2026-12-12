import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isTruthySetting, parseChannelTargets as parseAlertEmailRecipients } from "@/lib/settings/channel-values";
import { getAllSettings } from "@/lib/settings/service";
import { sendSmtpEmail, type EmailDeliveryInput, type EmailDeliveryResult, type SmtpConfig } from "@/lib/settings/smtp-transport";

export { parseAlertEmailRecipients };
export { assertSmtpReady, type EmailDeliveryInput, type EmailDeliveryResult, type SmtpConfig } from "@/lib/settings/smtp-transport";

function parseSmtpPort(value: string | undefined) {
	const port = Number(value || "587");
	return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : 587;
}

export async function getSmtpConfig(preloaded?: Awaited<ReturnType<typeof getAllSettings>>): Promise<SmtpConfig> {
	const settings = preloaded ?? (await getAllSettings());
	return {
		enabled: isTruthySetting(settings["smtp.enabled"]),
		host: settings["smtp.host"]?.trim() ?? "",
		port: parseSmtpPort(settings["smtp.port"]),
		user: settings["smtp.user"]?.trim() ?? "",
		pass: settings["smtp.pass"] ?? "",
		from: settings["smtp.from"]?.trim() ?? "",
		requireTls: isTruthySetting(settings["smtp.requireTls"]),
	};
}

export async function sendEmail(input: EmailDeliveryInput, preset?: SmtpConfig): Promise<EmailDeliveryResult> {
	return sendSmtpEmail(input, preset ?? getSmtpConfig);
}

export async function sendAlertEmail(input: {
	title: string;
	message: string;
	contextLines?: string[];
}) {
	const settings = await getAllSettings();
	const recipients = parseAlertEmailRecipients(settings["smtp.alertRecipients"]);
	if (recipients.length === 0) {
		throw new ValidationError(t("backend.notification.smtpAlertRecipientsAreNotConfigured"));
	}
	const body = [input.message, ...(input.contextLines ?? [])]
		.filter(Boolean)
		.join("\n");
	// The settings just read serve the SMTP config too: one read per alert instead of two.
	return sendEmail({
		to: recipients,
		subject: input.title,
		text: body,
	}, await getSmtpConfig(settings));
}
