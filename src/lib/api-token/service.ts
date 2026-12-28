import { randomBytes } from "node:crypto";
import { z } from "zod";
import { encodePageCursor, readPageCursor } from "@/lib/http/page-cursor";
import type { Prisma } from "@prisma/client";
import { accountAccess } from "@/lib/auth/identity-templates";
import { assertSessionCredentialBinding, assertSessionStillLive, type SessionPayload } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { prisma } from "@/lib/db";
import { AuthError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { lockUserRow } from "@/lib/auth/user-lock";
import { hashApiToken, tokenApprovalGrants } from "@/lib/auth/api-token-verification";
import { ALLOWED_API_TOKEN_SCOPES, effectiveTokenApprovalMode, isAllowedApiTokenScope } from "@/lib/auth/api-token-scopes";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";
import { apiTokenScopeAllowedForSession } from "./authorization";

const TOKEN_BYTES=32;
const TOKEN_PREFIX="whr_";

export function normalizeScopes(scopes?: string[]) {
  const normalized = Array.from(
    new Set((scopes ?? ["read"]).map((s) => s.trim()).filter(Boolean)),
  );
  const invalid = normalized.filter((scope) => !isAllowedApiTokenScope(scope));
  if (invalid.length > 0) {
    throw new ValidationError(
      t("backend.api-token.unsupportedScope", { scopes: invalid.join(", ") }),
    );
  }
  if (!normalized.length || (normalized.includes("read") && normalized.some(scope => scope.endsWith(":read")))) {
    throw new ValidationError(apiCopy("apiCopy.validation.invalidValue"), { field: "scopes" });
  }
  return normalized;
}

const API_TOKEN_SAFE_SELECT = {
  id: true,
  name: true,
  tokenPrefix: true,
  tokenSuffix: true,
  scopes: true,
  approvalMode: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
  teamId: true,
} as const;

export async function createApiToken(input: {
  session: SessionPayload;
  name: string;
  scopes?: string[];
  approvalMode?: ApprovalPolicyMode;
  expiresAt?: Date | null;
}) {
  const name = input.name.trim();
  if (!name) throw new ValidationError(t("backend.api-token.tokenNameIsRequired"));
  const { session } = input;
  const { userId, currentTeamId: teamId } = session;
  if (!teamId) throw new ForbiddenError(t("backend.api-token.activeCustomerRequired"));

  return prisma.$transaction(async (tx) => {
    // Customer deletion locks the team before updating its users' preferences.
    const [team] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM teams WHERE id = ${teamId} AND "deletedAt" IS NULL FOR SHARE`;
    if (!team) throw new ForbiddenError(t("backend.api-token.activeCustomerRequired"));

    await lockUserRow(tx, userId);
    const owner = await tx.user.findUnique({
      where: { id: userId },
      select: {
        passwordHash: true, sessionEpoch: true, status: true, mustChangePassword: true,
      },
    });
    if (!owner || owner.status !== "ACTIVE" || owner.mustChangePassword) {
      throw new AuthError(t("api.auth.sessionExpired"));
    }
    assertSessionCredentialBinding(session, owner);
    // The cookie itself, not only the account: signing this one device out
    // (its sid) or reaching its expiry while the request was in flight must
    // not leave a fresh bearer credential behind. Sign-out records the
    // revocation under the user row lock held above, so it is serialized
    // with this check.
    await assertSessionStillLive(tx, session);

    // RBAC imports can change the role key independently of its assigned users.
    const [adminGrant] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT r.id FROM "UserRole" ur JOIN "Role" r ON r.id = ur."roleId"
      WHERE ur."userId" = ${userId} AND r.key = 'admin' FOR SHARE OF ur, r`;
    let membership: { permissions: string[] } | undefined;
    if (!adminGrant) {
      // Editing a shared template does not touch any user's row.
      [membership] = await tx.$queryRaw<Array<{ permissions: string[] }>>`
        SELECT template.permissions FROM team_members AS member
        JOIN identity_templates AS template ON template.id = member."identityTemplateId"
        WHERE member."userId" = ${userId} AND member."teamId" = ${teamId}
        FOR SHARE OF member, template`;
      if (!membership) throw new ForbiddenError(t("backend.api-token.activeCustomerRequired"));
    }
    // The customer is live: it is locked above.
    const { roles, permissions } = accountAccess({
      roleKeys: adminGrant ? ["admin"] : [],
      liveMembership: membership ? { teamId, templatePermissions: membership.permissions } : null,
      liveSelectedTeamId: teamId,
    });
    if (!permissions.includes("api-token:manage")) {
      throw new ForbiddenError(t("apiCopy.insufficient.permissions.37e6815b"));
    }
    const scopes = normalizeScopes(input.scopes);
    const liveSession = { ...session, roles, permissions };
    const approvalMode = input.approvalMode ?? "high_risk";
    const effectiveMode = effectiveTokenApprovalMode({ scopes, approvalMode }, tokenApprovalGrants(liveSession));
    if ((approvalMode === "never" && effectiveMode !== "never") ||
        scopes.some((scope) => !apiTokenScopeAllowedForSession(scope, liveSession))) {
      throw new ForbiddenError(t("api.auth.scopeEscalation"));
    }

    const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
    const apiToken = await tx.apiToken.create({
      data: {
        name,
        tokenHash: hashApiToken(token),
        tokenPrefix: token.slice(0, 8),
        tokenSuffix: token.slice(-6),
        scopes,
        approvalMode,
        expiresAt: input.expiresAt ?? null,
        createdBy: userId,
        teamId,
      },
      select: { ...API_TOKEN_SAFE_SELECT, team: { select: { name: true, slug: true } } },
    });
    return { token, apiToken };
  });
}

export type TokenStatus = "all" | "active" | "unbound" | "expired" | "revoked";
type TokenPageOptions = { pageSize: number; cursor?: string; status?: TokenStatus };
const tokenKey = z.object({ createdAt: z.iso.datetime().transform(value => new Date(value)), id: z.string().min(1) });

/** Same live-customer membership or platform role that permits using a bound credential. */
function bindingWhere(userId: string): Prisma.ApiTokenWhereInput {
  return {
    creator: { status: { not: "DISABLED" }, mustChangePassword: false },
    team: { is: { deletedAt: null } },
    OR: [{ creator: { roles: { some: { role: { key: "admin" } } } } }, { team: { members: { some: { userId } } } }],
  };
}

function tokenStatusWhere(status: TokenStatus, now: Date, bound: Prisma.ApiTokenWhereInput): Prisma.ApiTokenWhereInput {
  if (status === "active" || status === "unbound") return {
    revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    AND: [status === "active" ? bound : { NOT: bound }],
  };
  if (status === "expired") return { revokedAt: null, expiresAt: { lte: now } };
  return status === "revoked" ? { revokedAt: { not: null } } : {};
}

async function withVisibleTeams<T extends { id: string }>(tx: Prisma.TransactionClient, userId: string, rows: T[]) {
  const visible = rows.length ? await tx.apiToken.findMany({
    where: { createdBy: userId, id: { in: rows.map(row => row.id) }, ...bindingWhere(userId) },
    select: { id: true, team: { select: { name: true, slug: true } } },
  }) : [];
  const teams = new Map(visible.map(row => [row.id, row.team]));
  return rows.map(row => ({ ...row, team: teams.get(row.id) ?? null }));
}

export async function listApiTokenPage(userId: string, { pageSize, cursor, status = "all" }: TokenPageOptions) {
  const now = new Date();
  const owner = { createdBy: userId };
  const bound = bindingWhere(userId);
  const filtered = tokenStatusWhere(status, now, bound);
  return prisma.$transaction(async tx => {
    const key = readPageCursor(cursor, tokenKey);
    const boundary = key ? { OR: [{ createdAt: { lt: key.createdAt } }, { createdAt: key.createdAt, id: { lt: key.id } }] } : {};
    const rows = await tx.apiToken.findMany({
      where: { ...owner, AND: [filtered, boundary] }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: pageSize + 1, select: API_TOKEN_SAFE_SELECT,
    });
    const tokens = await withVisibleTeams(tx, userId, rows.slice(0, pageSize));
    const totalTokens = await tx.apiToken.count({ where: owner });
    const activeTokens = await tx.apiToken.count({ where: { ...owner, ...tokenStatusWhere("active", now, bound) } });
    const total = status === "all" ? totalTokens : status === "active" ? activeTokens : await tx.apiToken.count({ where: { ...owner, ...filtered } });
    const last = tokens.at(-1);
    const nextCursor = rows.length > pageSize && last ? encodePageCursor({ createdAt: last.createdAt, id: last.id }) : null;
    return { tokens, total, totalTokens, activeTokens, nextCursor };
  }, { isolationLevel: "RepeatableRead" });
}

export async function revokeApiToken(input: { userId: string; id: string; auditTeamId?: string | null }) {
  const owned = { id: input.id, createdBy: input.userId };
  return prisma.$transaction(async (tx) => {
    const changed = await tx.apiToken.updateMany({ where: { ...owned, revokedAt: null }, data: { revokedAt: new Date() } });
    const token = await tx.apiToken.findUnique({ where: owned, select: API_TOKEN_SAFE_SELECT });
    if (!token) throw new NotFoundError(t("backend.api-token.tokenNotFound"));
    if (changed.count) {
      await writeAuditLog({
        actorType: "USER", actorId: input.userId, action: "api_token.revoke",
        teamId: input.auditTeamId !== undefined ? input.auditTeamId : token.teamId,
        detail: { tokenId: token.id, tokenPrefix: token.tokenPrefix, tokenSuffix: token.tokenSuffix, approvalMode: token.approvalMode },
      }, tx);
    }
    const [visible] = await withVisibleTeams(tx, input.userId, [token]);
    return visible!;
  });
}

export async function getApiTokenManager(session: SessionPayload, pageSize: number) {
  const [page, customer] = await Promise.all([
    listApiTokenPage(session.userId, { pageSize }),
    session.currentTeamId ? prisma.team.findUnique({ where: { id: session.currentTeamId }, select: { name: true } }) : null,
  ]);
  const allowedScopes = ALLOWED_API_TOKEN_SCOPES.filter((scope) =>
    apiTokenScopeAllowedForSession(scope, session),
  );
  return { page, allowedScopes, canSkipApproval: tokenApprovalGrants(session).canSkipApproval, currentCustomerName: customer?.name ?? null };
}
