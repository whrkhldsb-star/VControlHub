/**
 * Bearer token authentication for API routes.
 * Allows API Token holders (e.g. image:read, image:write) to access
 * endpoints without a session cookie.
 *
 * Usage in route.ts:
 *   const tokenAuth = await verifyBearerToken(request, "image:read");
 *   if (tokenAuth) { /* use tokenAuth.userId, tokenAuth.scopes *\/ }
 */
import { tokenApprovalGrants, verifyApiToken } from "./api-token-verification";
import { effectiveTokenApprovalMode, tokenAllowsPermission } from "./api-token-scopes";
import { loadApiTokenOwnerSession } from "./owner-session";
import { sessionHasPermission } from "./authorization";
import { canRouteValidateBearerToken } from "./bearer-route-policy";
import { noteRefusedApiToken } from "./bearer-token-refusals";
import { PLATFORM_ONLY_PERMISSIONS } from "./identity-templates";
import type { Permission } from "./rbac";
import type { SessionPayload } from "./session";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";
import { t } from "@/lib/i18n/service-translations";
import { rateLimitResponse } from "@/lib/http/rate-limit-presets";
import {
  getClientIp,
  isCredentialClientBlockedAsync,
  recordUnknownCredentialAsync,
} from "@/lib/rate-limit";

/** Unknown-credential counter shared by every token-authenticated API route (WebDAV keeps its own). */
const UNKNOWN_TOKEN_SCOPE = "api-token";

export type BearerTokenResult = {
  userId: string;
  scopes: string[];
  tokenId: string;
  session: SessionPayload;
};

/** Public token identifiers and the command policy allowed by the owner's live grants. */
export type BearerTokenIdentity = {
  id: string;
  name: string;
  tokenPrefix: string;
  tokenSuffix: string;
  approvalMode: ApprovalPolicyMode;
};

// A queued operation may need to revalidate the exact credential after the
// request ends. Keep its database id out of serialized session objects.
const verifiedBearerTokens = new WeakMap<object, BearerTokenIdentity>();

export function verifiedBearerTokenId(session: object): string | null {
  return verifiedBearerTokens.get(session)?.id ?? null;
}

/** The token behind a token session, as it was when the request presented it: a later rename does not change it. */
export function verifiedBearerToken(session: object): BearerTokenIdentity | null {
  return verifiedBearerTokens.get(session) ?? null;
}

/** Only public identifiers belong in audit records. */
export function tokenAuditDetail(session: object): Record<string, string> {
  const token = verifiedBearerToken(session);
  return token ? { tokenId: token.id, tokenName: token.name, tokenPrefix: token.tokenPrefix, tokenSuffix: token.tokenSuffix } : {};
}

const SAFE_TOKEN_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requestPathname(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "";
  }
}

export function hasBearerAuthorization(request: Request): boolean {
  return /^Bearer\s+/i.test(request.headers.get("authorization") ?? "");
}

type VerifiedBearer = { token: BearerTokenIdentity; scopes: string[]; owner: SessionPayload };
export type BearerAuthentication = { session: SessionPayload; scopes: string[]; tokenId: string };
/** What one operation asks of a token: any one of `required`, plus whichever of `optional` it also grants. */
export type BearerOperation = { required: Permission[]; optional?: Permission[]; readOnly: boolean };

/** Whether the token and its owner's current permissions both grant `permission`: never a platform-only one. */
function tokenGrants({ scopes, owner }: VerifiedBearer, permission: Permission): boolean {
  return !PLATFORM_ONLY_PERMISSIONS.has(permission) &&
    tokenAllowsPermission(scopes, permission) &&
    sessionHasPermission(owner, permission);
}

/**
 * The permissions one operation may use of those `grants`, or null when it grants none of the required ones.
 * A read permission never authorises a state-changing operation made with a token. Some handlers that write (a
 * ticket comment, cancelling one's own file job) accept a read permission for signed-in users. The route
 * allowlist and this check both apply before a token can write.
 */
function operationPermissions(grants: (permission: Permission) => boolean, operation: BearerOperation): Permission[] | null {
  const required = [...new Set(operation.required)].filter(
    (permission) => (operation.readOnly || !permission.endsWith(":read")) && grants(permission),
  );
  if (required.length === 0) return null;
  const optional = [...new Set(operation.optional ?? [])].filter(grants);
  return [...new Set([...required, ...optional])];
}

/** The owner's session cut down to `permissions`, known as the token's (see {@link verifiedBearerTokenId}). */
function tokenSession(owner: SessionPayload, token: BearerTokenIdentity, permissions: Permission[]): SessionPayload {
  const session: SessionPayload = { ...owner, roles: [], permissions };
  verifiedBearerTokens.set(session, token);
  return session;
}

export async function authenticateBearerForPermissions(
  request: Request,
  requiredPermissions: Permission[],
  optionalPermissions: Permission[] = [],
): Promise<BearerAuthentication | Response | null> {
  const bearer = await verifyBearerOwner(request);
  if (!bearer || bearer instanceof Response) return bearer;
  const permissions = operationPermissions((permission) => tokenGrants(bearer, permission), {
    required: requiredPermissions,
    optional: optionalPermissions,
    readOnly: SAFE_TOKEN_METHODS.has(request.method.toUpperCase()),
  });
  if (!permissions) {
    return Response.json(
      { error: t("api.auth.invalidToken") },
      { status: 403 },
    );
  }
  return { session: tokenSession(bearer.owner, bearer.token, permissions), scopes: bearer.scopes, tokenId: bearer.token.id };
}

/**
 * A token on an endpoint that takes several operations in one request method: the MCP endpoint, whose every call is
 * a POST. Its session holds each of `permissions` that the token's scopes and its owner's current permissions both
 * grant, platform-only ones excluded, under the token's customer. Unlike {@link authenticateBearerForPermissions} it
 * keeps read permissions on a POST, because the endpoint decides per operation: it must narrow the session with
 * {@link bearerSessionForOperation} before an operation acts. 403 when the token grants none of them.
 */
export async function authenticateBearerForOperations(
  request: Request,
  permissions: Permission[],
): Promise<BearerAuthentication | Response | null> {
  const bearer = await verifyBearerOwner(request);
  if (!bearer || bearer instanceof Response) return bearer;
  const granted = [...new Set(permissions)].filter((permission) => tokenGrants(bearer, permission));
  if (granted.length === 0) {
    return Response.json(
      { error: t("api.auth.invalidToken") },
      { status: 403 },
    );
  }
  return { session: tokenSession(bearer.owner, bearer.token, granted), scopes: bearer.scopes, tokenId: bearer.token.id };
}

/**
 * The session one operation of {@link authenticateBearerForOperations} may act with: what
 * {@link authenticateBearerForPermissions} grants a route with the same required and optional permissions, with
 * `readOnly` in place of the request method. Null when the session is not a token's or holds no required permission.
 * The narrowed session is still known as the token's ({@link verifiedBearerTokenId}).
 */
export function bearerSessionForOperation(session: SessionPayload, operation: BearerOperation): SessionPayload | null {
  const token = verifiedBearerTokens.get(session);
  if (!token) return null;
  const held = new Set(session.permissions ?? []);
  const permissions = operationPermissions((permission) => held.has(permission), operation);
  return permissions ? tokenSession(session, token, permissions) : null;
}

/** The token behind a request and its owner's live session under the token's customer, or why there is none. */
async function verifyBearerOwner(request: Request): Promise<VerifiedBearer | Response | null> {
  if (!hasBearerAuthorization(request)) return null;
  // The proxy's bearer policy, enforced again here: the proxy lets a request through on a plausible-looking
  // session cookie and a matching CSRF pair, both of which a script can fake, so a token presented to a route
  // that does not take tokens for this method must be refused by the route itself. Checked before the token
  // lookup, so such requests cost no query either.
  if (!canRouteValidateBearerToken(requestPathname(request), request.method)) {
    return Response.json(
      { error: t("api.auth.invalidToken") },
      { status: 403 },
    );
  }
  // Each lookup costs a database query, and read routes are reachable with any Bearer header and no cookie.
  // A client that keeps presenting tokens that do not exist is refused for a while, across every path.
  const clientIp = getClientIp(request);
  const refused = await isCredentialClientBlockedAsync(UNKNOWN_TOKEN_SCOPE, clientIp);
  if (refused.blocked) return rateLimitResponse(Math.max(1000, refused.retryAfterMs));
  const authHeader = request.headers.get("authorization") ?? "";
  const token = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
  const verified = token ? await verifyApiToken(token, (refused) => noteRefusedApiToken(refused, clientIp)) : null;
  if (!verified) {
    await recordUnknownCredentialAsync(UNKNOWN_TOKEN_SCOPE, clientIp);
    return Response.json(
      { error: t("api.auth.invalidToken") },
      { status: 401 },
    );
  }

  const owner = await loadApiTokenOwnerSession(verified.userId, verified.teamId);
  if (!owner) {
    return Response.json(
      { error: t("api.auth.invalidToken") },
      { status: 401 },
    );
  }
  const identity = {
    id: verified.tokenId, name: verified.name, tokenPrefix: verified.tokenPrefix, tokenSuffix: verified.tokenSuffix,
    approvalMode: effectiveTokenApprovalMode(verified, tokenApprovalGrants(owner)),
  };
  return { token: identity, scopes: verified.scopes, owner };
}

/**
 * Extract and verify a Bearer token from the Authorization header.
 * Returns null if no valid token found (caller should fall back to session auth).
 */
export async function verifyBearerToken(
  request: Request,
  requiredScope: Permission,
): Promise<BearerTokenResult | null> {
  if (!requiredScope) return null;
  const authenticated = await authenticateBearerForPermissions(
    request,
    [requiredScope],
  );
  if (!authenticated || authenticated instanceof Response) return null;
  return {
    userId: authenticated.session.userId,
    scopes: authenticated.scopes,
    tokenId: authenticated.tokenId,
    session: authenticated.session,
  };
}
