import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { getAppSlug } from "@/lib/settings/app-identity";
import { hostPrefixedCookieName } from "./cookie-prefix";

const logger = createLogger("auth:session");

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const REMEMBER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function readPositiveIntEnv(name: string, fallback: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getSessionTtlSeconds(remember = false) {
  const fallback = remember ? REMEMBER_SESSION_TTL_SECONDS : DEFAULT_SESSION_TTL_SECONDS;
  const envName = remember ? "AUTH_REMEMBER_SESSION_TTL_SECONDS" : "AUTH_SESSION_TTL_SECONDS";
  return readPositiveIntEnv(envName, fallback);
}

/**
 * Resolve the effective session TTL honouring (in priority order):
 *   1. Remember-me sessions: the `security.rememberSessionTtlSeconds` runtime
 *      setting (database, then AUTH_REMEMBER_SESSION_TTL_SECONDS, then default).
 *   2. Standard sessions: AUTH_SESSION_TTL_SECONDS, then the admin-configurable
 *      `session.timeout` setting.
 *   3. The hardcoded fallback.
 *
 * This is what makes the "会话超时（秒）" setting in the admin UI actually
 * govern how long a normal login stays valid.
 */
export async function getConfiguredSessionTtlSeconds(remember = false): Promise<number> {
  // "Remember me" sessions take their lifetime from the security policy
  // setting, resolved like every runtime setting (database, then
  // AUTH_REMEMBER_SESSION_TTL_SECONDS, then the default) so the settings page
  // shows the source that actually applies.
  if (!remember && process.env.AUTH_SESSION_TTL_SECONDS?.trim()) {
    return getSessionTtlSeconds(false);
  }
  if (remember) {
    try {
      const { getRuntimeSettingNumber } = await import("@/lib/settings/runtime");
      return await getRuntimeSettingNumber("security.rememberSessionTtlSeconds");
    } catch (error) {
      logger.warn("Failed to read security.rememberSessionTtlSeconds setting, using default remember-me duration", error);
    }
  }
  if (!remember) {
    try {
      const { getSetting } = await import("@/lib/settings/service");
      const raw = await getSetting("session.timeout");
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    } catch (error) {
      logger.warn("Failed to read session.timeout setting, using default session duration", error);
    }
  }
  return getSessionTtlSeconds(remember);
}

export function getSessionCookieName() {
  return config.auth.sessionCookieName || `${getAppSlug()}_session`;
}

export function getSessionCookieNameForWrite(isHttps: boolean): string {
  const base = getSessionCookieName();
  if (config.auth.sessionCookieName) return base;
  return hostPrefixedCookieName(base, isHttps);
}

export function getPending2faCookieName() {
  return `${getAppSlug()}_pending_2fa`;
}

export function getPending2faCookieNameForWrite(isHttps: boolean): string {
  return hostPrefixedCookieName(getPending2faCookieName(), isHttps);
}

export function getSessionIdentity() {
  const appSlug = getAppSlug();
  const issuer = config.auth.sessionIssuer || appSlug;
  const audience = config.auth.sessionAudience || `${appSlug}-console`;
  return { issuer, audience };
}
