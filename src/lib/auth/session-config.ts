import { config } from "@/lib/config/env";
import { getAppSlug } from "@/lib/settings/app-identity";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";

/** How long a new session lasts: as saved in the settings, else from the environment, else the default. */
export function getConfiguredSessionTtlSeconds(remember = false): Promise<number> {
  return getRuntimeSettingNumber(remember ? "security.rememberSessionTtlSeconds" : "session.timeout");
}

export function getSessionCookieName() {
  return config.auth.sessionCookieName || `${getAppSlug()}_session`;
}

export function getPending2faCookieName() {
  return `${getAppSlug()}_pending_2fa`;
}

export function getSessionIdentity() {
  const appSlug = getAppSlug();
  const issuer = config.auth.sessionIssuer || appSlug;
  const audience = config.auth.sessionAudience || `${appSlug}-console`;
  return { issuer, audience };
}
