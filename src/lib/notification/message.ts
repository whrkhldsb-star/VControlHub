/**
 * Locale-independent notification copy. A notification row stores an event
 * code plus parameters next to the rendered fallback text, and is rendered in
 * the viewer's language when shown (see dictionaries/notification-messages).
 * Client-safe: no database or server-only imports.
 */
import { browserT } from "@/lib/i18n/browser-translations";
import { knownLabel, type Locale } from "@/lib/i18n/core";
import { localizeRequestTitle } from "@/lib/i18n/request-title";

export type NotificationParams = Record<string, string | number>;

export type NotificationMessageCode =
  | "commandPending"
  | "commandApproved"
  // compat(remove by 2027-06-30): stored by releases up to 0.2.1, which announced a command's release besides its result.
  | "commandAutoSubmitted"
  | "commandConfirmed"
  | "commandSubmitted"
  | "commandRejected"
  | "commandCompleted"
  | "commandFailed"
  | "commandAutoCompleted"
  | "commandAutoFailed"
  | "aiWaiting"
  | "commandCancelled"
  | "downloadCompleted"
  | "downloadFailed"
  | "downloadFailedWithReason"
  | "taskConsecutiveFailed"
  | "taskFailedOnce"
  | "taskMissed"
  | "quickServiceInstalled"
  | "quickServiceInstallFailed"
  | "costBudgetAlert"
  | "costBudgetExhausted"
  | "ticketSlaEscalated"
  | "ticketSlaBreached"
  | "ticketAssigned"
  | "ticketStatusChanged"
  | "ticketCommented"
  | "itsmFanOutFailed"
  | "alertTest"
  | "alertFired"
  | "alertOffline"
  | "alertResolved"
  | "alertBackOnline"
  | "alertServicesDown"
  | "alertServicesBack"
  | "alertEscalated";

export type NotificationMessage = { code: NotificationMessageCode; params?: NotificationParams };

type Translate = (key: string, vars?: NotificationParams) => string;

type LocalizableNotification = {
  title: string;
  message: string;
  messageCode?: string | null;
  messageParams?: unknown;
};

function isParams(value: unknown): value is NotificationParams {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.values(value).every((v) => typeof v === "string" || typeof v === "number");
}

/** Resolve `<name>Key` params into `{name}` labels; null if a key is unknown. */
function resolveParams(params: NotificationParams, translate: Translate): NotificationParams | null {
  const vars: NotificationParams = {};
  for (const [name, value] of Object.entries(params)) {
    if (name.endsWith("Key") && typeof value === "string") {
      const label = translate(value);
      if (label === value) return null;
      vars[name.slice(0, -3)] = label;
    } else {
      vars[name] = name === "title" && typeof value === "string" ? localizeRequestTitle(value, translate) : value;
    }
  }
  return vars;
}

/** Title and message for `code`, or null for each part the dictionary lacks. */
function renderParts(code: string, params: NotificationParams, translate: Translate) {
  const vars = resolveParams(params, translate);
  if (!vars) return { title: null, message: null };
  const part = (field: "title" | "message") => {
    return knownLabel(translate, `notification.${code}.${field}`, vars);
  };
  return { title: part("title"), message: part("message") };
}

/** Stored text for a new row, in the default locale. */
export function renderNotificationFallback(notice: NotificationMessage, locale: Locale = "zh", translate = browserT) {
  const parts = renderParts(notice.code, notice.params ?? {}, (key, vars) => translate(key, locale, vars));
  return { title: parts.title ?? notice.code, message: parts.message ?? "" };
}

/** Title and message in the viewer's language, falling back to the stored text. */
export function localizeNotification(notification: LocalizableNotification, translate: Translate, locale?: Locale) {
  const { messageCode, messageParams } = notification;
  if (!messageCode) return { title: notification.title, message: notification.message };
  const params = isParams(messageParams) ? messageParams : {};
  const parts = renderParts(messageCode, locale === "en" && params.errorEn ? { ...params, error: params.errorEn } : params, translate);
  return { title: parts.title ?? notification.title, message: parts.message ?? notification.message };
}
