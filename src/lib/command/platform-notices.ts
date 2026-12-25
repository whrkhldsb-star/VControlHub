import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/service-translations";
import { localizeDispatchDenial } from "@/lib/ssh/agent-dispatch-denial";

/**
 * What the platform itself adds to a command's error output. The executors run without a reader and store these
 * sentences as they are written here; a reader gets them in their language, beside the server's own words, which stay
 * as they came.
 */
export const PLATFORM_NOTICE = {
  cancelled: "Command has been cancelled; SSH subprocess terminated.",
  cancelledBeforeDispatch: "Command cancelled before dispatch",
  cancelRequested: (reason?: string) => `Command cancellation requested.${reason ? ` Reason: ${reason}` : ""}`,
  mayStillRun: "The local SSH connection was closed; the remote process may still be running — check it before running the command again.",
  connectionClosed: "SSH connection closed.",
  timedOut: (timeoutMs: number) => `Command execution exceeded ${timeoutMs}ms, terminated.`,
  noAgent: (server: string) => `Agent unavailable on ${server}; Windows nodes have no SSH fallback channel.`,
  stoppedUnverified: "Stopped by the platform, not by an operator: the cancellation state of this command could not be read from the database (the lookup failed or took over 5 seconds), and a command that cannot be cancelled is not left running.",
} as const;

const EXACT: Record<string, string> = {
  [PLATFORM_NOTICE.cancelled]: "backend.command.notice.cancelled",
  [PLATFORM_NOTICE.cancelledBeforeDispatch]: "backend.command.notice.cancelledBeforeDispatch",
  [PLATFORM_NOTICE.mayStillRun]: "backend.command.notice.mayStillRun",
  [PLATFORM_NOTICE.connectionClosed]: "backend.command.notice.connectionClosed",
  [PLATFORM_NOTICE.stoppedUnverified]: "backend.command.notice.stoppedUnverified",
  // The ssh2 library's words for a refused login, stored as the reason a command never started.
  "All configured authentication methods failed": "backend.command.notice.loginRefused",
};

function localizeLine(line: string, locale: Locale): string {
  const exact = EXACT[line.trim()];
  if (exact) return t(exact, locale);
  const cancelled = /^Command cancellation requested\.(?: Reason: (.+))?$/.exec(line.trim());
  if (cancelled) return cancelled[1] ? t("backend.command.notice.cancelRequestedBecause", locale, { reason: cancelled[1] }) : t("backend.command.notice.cancelRequested", locale);
  const timeout = /^Command execution exceeded (\d+)ms, terminated\.$/.exec(line.trim());
  if (timeout) return t("backend.command.notice.timedOut", locale, { seconds: String(Math.round(Number(timeout[1]) / 1000)) });
  const agent = /^Agent unavailable on (.+); Windows nodes have no SSH fallback channel\.$/.exec(line.trim());
  if (agent) return t("backend.command.notice.noAgent", locale, { name: agent[1]! });
  return localizeDispatchDenial(line.trim(), locale) ?? line;
}

/** A command's error output with the platform's own sentences in the reader's language. */
export function localizePlatformNotices(text: string | null, locale: Locale): string | null {
  return text === null ? null : text.split("\n").map((line) => localizeLine(line, locale)).join("\n");
}
