import { NextRequest } from "next/server";
import { z } from "zod";
import { getSessionCookieName, verifySessionToken } from "@/lib/auth/session";
import { withApiRoute } from "@/lib/auth/api-guard";
import { WS_TOKEN_LIMIT } from "@/lib/http/rate-limit-presets";
import { AuthError, ForbiddenError } from "@/lib/errors";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { mintRdpTicket, rdpOriginAllowed } from "@/lib/rdp/tickets";
import { auditUserAction } from "@/lib/auth/audit-log";
import { WS_ORIGIN_REFUSAL } from "@/lib/auth/ws-origin";
import { t } from "@/lib/i18n/service-translations";
import { jsonResponse } from "@/lib/http/json-response";

/** Cookie-authenticated only. Send the ticket as the first /rdp WS frame, never a URL. */
export async function POST(request: NextRequest) {
 return withApiRoute(request, {
  permission: "server:ssh", rateLimit: WS_TOKEN_LIMIT,
  bodySchema: z.object({ serverId: z.string().min(1).max(128) }).strict(),
 }, async ({session, body}) => {
  const origin = request.headers.get("origin") ?? "";
  // TLS may terminate at the trusted reverse proxy; request.url can be internal HTTP.
  // Trust only explicitly configured public origins, never arbitrary forwarded headers.
  const baseSessionName = getSessionCookieName();
  const cookie =
    (!baseSessionName.startsWith("__Host-") ? request.cookies.get(`__Host-${baseSessionName}`)?.value : undefined) ??
    request.cookies.get(baseSessionName)?.value;
  if (!cookie) throw new AuthError();
  // API bearer authentication must never substitute for this cookie session.
  if (request.headers.has("authorization")) throw new ForbiddenError();
  const cookieSession = await verifySessionToken(cookie);
  if (cookieSession.mustChangePassword || !sessionHasPermission(cookieSession, "server:ssh") || cookieSession.userId !== session.userId || cookieSession.currentTeamId !== session.currentTeamId) throw new ForbiddenError();
  if (!rdpOriginAllowed(origin)) {
    const message = t("api.auth.gatewayOriginNotConfigured");
    return jsonResponse({ code: "FORBIDDEN", reason: WS_ORIGIN_REFUSAL, message, error: message }, { status: 403 });
  }
  const token = await mintRdpTicket(body.serverId, cookieSession, cookie, origin);
  await auditUserAction(session.userId, "server.rdp.ticket", { serverId: body.serverId }, undefined, session.currentTeamId ?? null);
  return jsonResponse({token, expiresIn: 30, path: "/rdp", protocol: "guacamole"}, {headers: {"Cache-Control":"no-store", "Pragma":"no-cache"}});
 });
}
