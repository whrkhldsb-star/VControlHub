import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * WebDAV authentication — Bearer API token or Basic (password = API token).
 * Builds a SessionPayload from the token owner so storage grants/RBAC apply.
 */
import type { SessionPayload } from "@/lib/auth/session";
import type { Permission } from "@/lib/auth/rbac";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadApiTokenOwnerSession } from "@/lib/auth/owner-session";
import { verifyApiToken } from "@/lib/auth/api-token-verification";
import { noteRefusedApiToken } from "@/lib/auth/bearer-token-refusals";
import { AuthError } from "@/lib/errors";
import { getClientIp } from "@/lib/rate-limit";

export type WebDavAuth = {
  session: SessionPayload;
  tokenId: string;
  scopes: string[];
};

export function webDavTokenAllows(
  scopes: string[],
  needed: "read" | "write" | "delete",
): boolean {
  if (needed === "read") {
    return scopes.includes("storage:read") || scopes.includes("read");
  }
  if (needed === "write") {
    return scopes.includes("storage:write");
  }
  return scopes.includes("storage:delete");
}

export function webDavScopeForMethod(method: string): "read" | "write" | "delete" {
  const m = method.toUpperCase();
  if (m === "DELETE") return "delete";
  if (m === "PUT" || m === "MKCOL" || m === "MOVE" || m === "COPY" || m === "PROPPATCH") {
    return "write";
  }
  return "read";
}

/**
 * A presented token that does not exist (or has expired or been revoked). Told apart from a real token that
 * may not do what was asked: only this one counts towards refusing the client (src/lib/rate-limit/index.ts).
 */
export class UnknownWebDavTokenError extends AuthError {}

async function authFromToken(
  token: string,
  needed: "read" | "write" | "delete",
  refusal: string,
  { method, clientIp }: { method: string; clientIp: string },
): Promise<WebDavAuth | null> {
  const result = await verifyApiToken(token, (refused) => noteRefusedApiToken(refused, clientIp));
  if (!result) throw new UnknownWebDavTokenError(refusal);
  if (!webDavTokenAllows(result.scopes, needed)) return null;
  const session = await loadApiTokenOwnerSession(result.userId, result.teamId);
  if (!session) return null;
  const requiredPermission = `storage:${needed}` as Permission;
  if (!sessionHasPermission(session, requiredPermission)) return null;
  if (["COPY", "MOVE"].includes(method.toUpperCase()) &&
      (!webDavTokenAllows(result.scopes, "read") || !sessionHasPermission(session, "storage:read"))) return null;
  // Compound verbs need more than their primary permission. Carry only the
  // token/owner intersection, never platform roles or node-manager bypasses.
  const permissions = (["read", "write", "delete"] as const)
    .filter((operation) => webDavTokenAllows(result.scopes, operation) && sessionHasPermission(session, `storage:${operation}`))
    .map((operation) => `storage:${operation}` as Permission);
  return {
    session: { ...session, roles: [], permissions },
    tokenId: result.tokenId,
    scopes: result.scopes,
  };
}

/**
 * Resolve WebDAV credentials from Authorization header.
 * Supports:
 *  - Bearer <api-token>
 *  - Basic base64(username:api-token)  — username is ignored for auth, token is password
 */
export async function authenticateWebDavRequest(
  request: Request,
  method: string,
): Promise<WebDavAuth> {
  const needed = webDavScopeForMethod(method);
  const header = request.headers.get("authorization") ?? "";
  const from = { method, clientIp: getClientIp(request) };

  if (header.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    const refusal = apiCopy("apiCopy.invalid.or.insufficient.webdav.token.2632f324");
    const auth = token ? await authFromToken(token, needed, refusal, from) : null;
    if (!auth) throw new AuthError(refusal);
    return auth;
  }

  if (header.startsWith("Basic ")) {
    const encoded = header.slice(6).trim();
    try {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      const password = colon >= 0 ? decoded.slice(colon + 1) : decoded;
      const refusal = apiCopy("apiCopy.invalid.or.insufficient.webdav.credentials.fda12ceb");
      const auth = password ? await authFromToken(password.trim(), needed, refusal, from) : null;
      if (!auth) throw new AuthError(refusal);
      return auth;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError(apiCopy("apiCopy.invalid.basic.authorization.688c3a3e"));
    }
  }

  throw new AuthError(apiCopy("apiCopy.webdav.requires.bearer.or.basic.authentication.14b159c7"));
}

export function webDavUnauthorizedResponse(realm = "VControlHub WebDAV"): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "WWW-Authenticate": `Basic realm="${realm}", charset="UTF-8"`,
      "DAV": "1",
      "MS-Author-Via": "DAV",
    },
  });
}
