import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/service-translations";
import { sshFailureKind } from "./host-key-error";

/**
 * Why a connection to a server failed, in the reader's language and with what to do next. ssh2 and the socket say
 * "All configured authentication methods failed" or "connect ECONNREFUSED 10.0.0.1:22"; a failure of no known kind
 * keeps its own words.
 */
export function describeSshFailure(detail: string, locale?: Locale): string {
  const kind = sshFailureKind(detail);
  return kind ? t(`backend.ssh.failure.${kind}`, locale) : detail;
}
