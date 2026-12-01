/**
 * The HMAC key behind every session-scoped token (session cookies, pending
 * second-factor tickets, and the keys derived from them).
 *
 * A leaf module so code that only needs to recognise a genuine cookie (the
 * WebSocket sign-out fan-out, see `session-revocation-key.ts`) does not import
 * `@/lib/auth/session`, which many route tests mock partially.
 */
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";

const logger = createLogger("auth:session");

const PLACEHOLDER_SESSION_SECRET_PATTERN =
  /(?:REPLACE_WITH|CHANGE_ME|CHANGE_THIS|YOUR_SECRET|dev-only-session-secret|placeholder)/i;

export function getSessionSecret(): string {
  const secret = config.auth.sessionSecret;
  if (!secret) {
    if (config.isProduction) {
      throw new Error("AUTH_SESSION_SECRET must be set in production. Set it in .env.local");
    }
    logger.warn("using default development session secret; set AUTH_SESSION_SECRET for production");
    return "dev-only-session-secret-change-me";
  }
  if (config.isProduction) {
    const trimmed = secret.trim();
    if (Buffer.byteLength(trimmed, "utf8") < 32 || PLACEHOLDER_SESSION_SECRET_PATTERN.test(trimmed)) {
      throw new Error(
        "AUTH_SESSION_SECRET in production must be at least 32 bytes and not a placeholder value",
      );
    }
  }
  return secret;
}
