import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { z } from "zod";

import { createSshWsHandshakeToken } from "@/lib/auth/ssh-ws-token";
import { getSessionCookieName } from "@/lib/auth/session";
import { WS_ORIGIN_REFUSAL, wsOriginAllowed } from "@/lib/auth/ws-origin";
import { t } from "@/lib/i18n/service-translations";
import { config } from "@/lib/config/env";
import { withApiRoute } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { WS_TOKEN_LIMIT } from "@/lib/http/rate-limit-presets";

import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";
const HANDSHAKE_TTL_MS = 60_000;

const requestSchema = z.object({
  serverId: z.string().min(1),
});

function resolveRequestOrigin(request: NextRequest) {
  const origin = request.headers.get("origin")?.trim();
  if (origin) return origin;
  return new URL(request.url).origin;
}

/**
 * POST /api/auth/ws-token
 * Returns a short-lived, per-session SSH WebSocket handshake token.
 * Never returns SSH_WS_SECRET to the browser.
 */
export async function POST(request: NextRequest) {
  return withApiRoute(
    request,
    {
      permission: "server:ssh",
      rateLimit: WS_TOKEN_LIMIT,
      bodySchema: requestSchema,
    },
    async ({ session, body }) => {
      // Multi-tenant: never mint a handshake for a server outside the caller's team.
      const teamAccess = await assertServerTeamAccess(session, body.serverId, "connect");
      if (!teamAccess.ok) return teamAccess.response;

      // The canonical trimmed secret (config.ssh.wsSecret): the gateway verifies with exactly this key, so a stray
      // space or newline in the env file no longer makes every handshake fail, and a blank one counts as unset.
      const secret = config.ssh.wsSecret;
      if (!secret) {
        return apiError({
          status: 503,
          code: "SSH_GATEWAY_NOT_CONFIGURED",
          message: apiCopy("apiCopy.ssh.ws.secret.not.configured.588c1536"),
        });
      }

      // Bind the handshake to the HttpOnly session cookie value so the WS proxy
      // can authenticate via Cookie without putting the JWT in the query string.
      // Only the cookie is accepted: a caller-supplied session id would let the
      // handshake be bound to a session other than the one being authenticated.
      // Trimmed as the gateway trims the cookie it binds the handshake to (resolveSshSessionToken).
      const baseSessionName = getSessionCookieName();
      const sessionId = (
        (!baseSessionName.startsWith("__Host-") ? request.cookies.get(`__Host-${baseSessionName}`)?.value : undefined) ??
        request.cookies.get(baseSessionName)?.value
      )?.trim();
      if (!sessionId) {
        return jsonResponse({ error: apiCopy("apiCopy.missing.session.01c10f66") }, { status: 401 });
      }

      const origin = resolveRequestOrigin(request);
      if (!wsOriginAllowed(origin, config.ssh.wsAllowedOrigins)) {
        const message = t("api.auth.gatewayOriginNotConfigured");
        return jsonResponse({ code: "FORBIDDEN", reason: WS_ORIGIN_REFUSAL, message, error: message }, { status: 403 });
      }
      const token = createSshWsHandshakeToken({
        userId: session.userId,
        serverId: body.serverId,
        origin,
        sessionId,
        secret,
        ttlMs: HANDSHAKE_TTL_MS,
      });

      return jsonResponse({ token, expiresIn: HANDSHAKE_TTL_MS / 1000 });
    },
  );
}
