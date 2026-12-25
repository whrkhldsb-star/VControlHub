import { interpolate, type Locale } from "@/lib/i18n/core";
import * as requests from "@/lib/i18n/dictionaries/requests-page";
import { serviceTranslations } from "@/lib/i18n/service-translations";
import { decodeStructuredMessage, encodeStructuredMessage, type StructuredMessage } from "@/lib/i18n/structured-message";
import { localizePlatformNotices } from "./platform-notices";

type LogCode = `requestsPage.log.${string}`;

export function commandLog(code: LogCode, params?: StructuredMessage["params"]) {
  return encodeStructuredMessage({ code, params });
}

export function approvedEndpointLog(server: { username: string; host: string; port: number }) {
  return commandLog("requestsPage.log.endpoint", { endpoint: `${server.username}@${server.host}:${server.port}` });
}

const fixedMessages = [
  "backend.command.enqueuedFromCreate", "backend.command.enqueuedFromApproval", "backend.command.rejectedSummary",
  "backend.command.connectionChanged", "backend.scheduled-task.requestSuperseded",
];

/** Call only for visible ExecutionLog.summary values, before mixing them with any server output. */
export function localizeCommandLog(summary: string, locale: Locale): string {
  for (const key of fixedMessages) {
    if (summary === serviceTranslations.zh[key] || summary === serviceTranslations.en[key]) return serviceTranslations[locale][key]!;
  }
  const event = decodeStructuredMessage(summary);
  // Why a target was given up is its error output as well.
  if (!event?.code.startsWith("requestsPage.log.")) return localizePlatformNotices(summary, locale) ?? summary;
  const catalog = requests[locale];
  const template = catalog[event.code];
  if (!template) return summary;
  const params = { ...event.params };
  if (params.reason) params.reason = catalog[`requestsPage.halt.${params.reason}`] ?? params.reason;
  if (params.status) params.status = catalog[`requestsPage.status.${params.status}`] ?? params.status;
  return interpolate(template, params);
}
