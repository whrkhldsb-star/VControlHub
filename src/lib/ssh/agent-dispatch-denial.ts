import type { Locale } from "@/lib/i18n/core";
import { serviceTranslations, t } from "@/lib/i18n/service-translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";

/**
 * The hub refuses to hand a queued command to the Agent when its requester may no longer run it on that server.
 * `ServerAgentJob` has no reason column: the refusal is stored as the job's stderr, which users see as the target's
 * output, so this module is the only place that writes or reads that text. Hubs before it wrote the same text, so
 * their rows decode the same way.
 */
export type AgentDispatchDenial = { code: "AUTHORIZATION_REVOKED"; reason: string };

const DENIED = "Command dispatch denied:";
/** Why assertRequesterMayExecuteCommand refuses somebody. */
const REASONS = Object.keys(serviceTranslations.en).filter((key) => key.startsWith("backend.stored.requester."));

/** The stderr recorded on a job (and on its command target) the hub refused to dispatch, in English like the platform's other notices. */
export function agentDispatchDenialText(reason: string) {
  return `${DENIED} ${localizeStoredSentence(reason, "en")}`;
}

/** Such a line for its reader; null when it is something else. */
export function localizeDispatchDenial(line: string, locale: Locale): string | null {
  if (!line.startsWith(DENIED)) return null;
  const stored = line.slice(DENIED.length).trim();
  const known = REASONS.find((key) => t(key, "en") === stored);
  return t("backend.command.notice.dispatchDenied", locale, { reason: known ? t(known, locale) : localizeStoredSentence(stored, locale) });
}

/**
 * Whether a finished job was refused at dispatch. An Agent completes only jobs it claimed, so the refusal is the
 * one way a job ends FAILED without a claim; the stored text then names the reason.
 */
export function readAgentDispatchDenial(job: { status: string; claimedAt: Date | null; stderr: string | null }): AgentDispatchDenial | null {
  if (job.status !== "FAILED" || job.claimedAt != null || !job.stderr?.startsWith(DENIED)) return null;
  return { code: "AUTHORIZATION_REVOKED", reason: job.stderr.slice(DENIED.length).trim() };
}
