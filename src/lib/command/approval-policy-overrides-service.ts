/**
 * CRUD & dry-run resolution service for layered `ApprovalPolicyOverride` rules
 *
 * Security invariants:
 * - Platform admins only (`user:manage` + `isGlobalTeamManager` / `team:manage`).
 * - Writing `aiMaxAutomationMode` or `aiFullAutoAllowCritical` requires
 *   `ai:ops:manage` (mirrors `/api/settings` PATCH).
 * - Optimistic concurrency via `expectedVersion` (`version + 1` CAS) on PATCH
 *   and DELETE, plus unique `scopeKey` (`team:<id>`, `tag:<t>`, `team:<id>|tag:<t>`).
 * - Every mutation audits with `WARNING` severity when relaxing platform
 *   defaults or deleting/disabling a tightening rule.
 */
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { prismaErrorCode } from "@/lib/errors/adapters";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { APPROVAL_OVERRIDE_CONFLICT, buildApprovalOverrideScopeKey, overrideRelaxes, POLICY_TAG_REGEX, type ApprovalPolicyOverrideRule, type OverrideField } from "./approval-policy";
import { type ApprovalPolicyMode, type ApprovalPolicySnapshot, type MaxAiAutomationMode } from "@/lib/settings/command-policy";
import {
  getApprovalPolicySettings,
  getScopedApprovalPolicies,
  invalidateApprovalPolicyOverrideCache,
  MAX_LOADED_POLICY_OVERRIDES,
} from "./approval-policy-settings";

const nullablePolicyMode = z.enum(["always", "high_risk", "never"]).nullable().optional().default(null);
const nullableMaxMode = z.enum(["plan", "confirm", "auto", "full_auto"]).nullable().optional().default(null);
const nullableTagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(POLICY_TAG_REGEX, "Invalid policy tag format")
  .nullable()
  .optional()
  .default(null);

export const approvalPolicyOverrideBodySchema = z
  .object({
    teamId: z.string().trim().min(1).nullable().optional().default(null),
    serverTag: nullableTagSchema,
    commandApprovalPolicy: nullablePolicyMode,
    aiCommandApprovalPolicy: nullablePolicyMode,
    deployApprovalPolicy: nullablePolicyMode,
    aiMaxAutomationMode: nullableMaxMode,
    aiFullAutoAllowCritical: z.literal(false).nullable().optional().default(null),
    description: z.string().trim().max(200).nullable().optional().default(null),
    enabled: z.boolean().optional().default(true),
  })
  .superRefine((data, ctx) => {
    if (!data.teamId && !data.serverTag) {
      ctx.addIssue({
        code: "custom",
        message: "Select a customer or a policy tag (global scope is not allowed)",
        path: ["teamId"],
      });
    }
    const hasField =
      data.commandApprovalPolicy !== null ||
      data.aiCommandApprovalPolicy !== null ||
      data.deployApprovalPolicy !== null ||
      data.aiMaxAutomationMode !== null ||
      data.aiFullAutoAllowCritical === false;
    if (!hasField) {
      ctx.addIssue({
        code: "custom",
        message: "At least one policy override field must be set",
        path: ["commandApprovalPolicy"],
      });
    }
  });

export const approvalPolicyOverridePatchSchema = approvalPolicyOverrideBodySchema.safeExtend({
  expectedVersion: z.number().int().min(1),
});

export const approvalPolicyOverrideDeleteSchema = z.object({
  expectedVersion: z.number().int().min(1),
});

export const approvalPolicyOverrideResolveSchema = z.object({
  serverIds: z.array(z.string().trim().min(1)).min(1).max(100),
});

export type ApprovalPolicyOverrideBody = z.infer<typeof approvalPolicyOverrideBodySchema>;

export type ApprovalPolicyOverrideDTO = {
  id: string;
  version: number;
  scopeKey: string;
  teamId: string | null;
  teamName: string | null;
  teamDeleted: boolean;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description: string | null;
  enabled: boolean;
  relaxes: OverrideField[];
  createdById: string;
  updatedById: string | null;
  createdAt: string;
  updatedAt: string;
};

export function assertPlatformPolicyAdmin(session: SessionPayload): void {
  if (!isGlobalTeamManager(session) || !sessionHasPermission(session, "team:manage")) {
    throw new ForbiddenError(t("backend.approvalOverride.platformAdminRequired"));
  }
}

function toRule(row: {
  id: string;
  version: number;
  teamId: string | null;
  serverTag: string | null;
  commandApprovalPolicy: string | null;
  aiCommandApprovalPolicy: string | null;
  deployApprovalPolicy: string | null;
  aiMaxAutomationMode: string | null;
  aiFullAutoAllowCritical: boolean | null;
  description: string | null;
}): ApprovalPolicyOverrideRule {
  return {
    id: row.id,
    version: row.version,
    teamId: row.teamId,
    serverTag: row.serverTag,
    commandApprovalPolicy: row.commandApprovalPolicy as ApprovalPolicyMode | null,
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy as ApprovalPolicyMode | null,
    deployApprovalPolicy: row.deployApprovalPolicy as ApprovalPolicyMode | null,
    aiMaxAutomationMode: row.aiMaxAutomationMode as MaxAiAutomationMode | null,
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? false : null,
    description: row.description,
  };
}

function toDto(
  row: {
    id: string;
    version: number;
    scopeKey: string;
    teamId: string | null;
    serverTag: string | null;
    commandApprovalPolicy: string | null;
    aiCommandApprovalPolicy: string | null;
    deployApprovalPolicy: string | null;
    aiMaxAutomationMode: string | null;
    aiFullAutoAllowCritical: boolean | null;
    description: string | null;
    enabled: boolean;
    createdById: string;
    updatedById: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  platform: ApprovalPolicySnapshot,
  teamsById: Map<string, { name: string; deleted: boolean }>,
): ApprovalPolicyOverrideDTO {
  const team = row.teamId ? teamsById.get(row.teamId) : undefined;
  return {
    id: row.id,
    version: row.version,
    scopeKey: row.scopeKey,
    teamId: row.teamId,
    teamName: row.teamId ? (team?.name ?? null) : null,
    teamDeleted: row.teamId ? (team ? team.deleted : true) : false,
    serverTag: row.serverTag,
    commandApprovalPolicy: row.commandApprovalPolicy as ApprovalPolicyMode | null,
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy as ApprovalPolicyMode | null,
    deployApprovalPolicy: row.deployApprovalPolicy as ApprovalPolicyMode | null,
    aiMaxAutomationMode: row.aiMaxAutomationMode as MaxAiAutomationMode | null,
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? false : null,
    description: row.description,
    enabled: row.enabled,
    relaxes: overrideRelaxes(toRule(row), platform),
    createdById: row.createdById,
    updatedById: row.updatedById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isTighteningRule(rule: ApprovalPolicyOverrideRule, platform: ApprovalPolicySnapshot): boolean {
  if (rule.aiMaxAutomationMode !== null || rule.aiFullAutoAllowCritical === false) return true;
  const relaxes = overrideRelaxes(rule, platform);
  const hasApprovalField =
    rule.commandApprovalPolicy !== null ||
    rule.aiCommandApprovalPolicy !== null ||
    rule.deployApprovalPolicy !== null;
  return hasApprovalField && relaxes.length === 0;
}

export async function listApprovalPolicyOverrides(session: SessionPayload) {
  assertPlatformPolicyAdmin(session);
  const [rows, platform, teams, tagRows] = await Promise.all([
    prisma.approvalPolicyOverride.findMany({
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: MAX_LOADED_POLICY_OVERRIDES,
    }),
    getApprovalPolicySettings({ fresh: true }),
    prisma.team.findMany({
      orderBy: [{ name: "asc" }, { id: "asc" }],
      select: { id: true, name: true, deletedAt: true },
      take: 500,
    }),
    prisma.$queryRaw<Array<{ tag: string }>>`
      SELECT DISTINCT tag FROM (
        SELECT unnest("policyTags") AS tag FROM servers
        UNION
        SELECT "serverTag" AS tag FROM approval_policy_overrides WHERE "serverTag" IS NOT NULL
      ) AS all_tags
      WHERE tag IS NOT NULL AND tag <> ''
      ORDER BY tag ASC
      LIMIT 200
    `,
  ]);

  const teamsById = new Map(
    teams.map((team) => [team.id, { name: team.name, deleted: team.deletedAt !== null }]),
  );

  return {
    overrides: rows.map((row) => toDto(row, platform, teamsById)),
    platform,
    customers: teams.map((team) => ({
      id: team.id,
      name: team.name,
      deleted: team.deletedAt !== null,
    })),
    knownPolicyTags: tagRows.map((row) => row.tag),
    canManageAiCeilings: sessionHasPermission(session, "ai:ops:manage"),
    limits: { maxRules: MAX_LOADED_POLICY_OVERRIDES },
  };
}

export async function createApprovalPolicyOverride(
  body: ApprovalPolicyOverrideBody,
  session: SessionPayload,
): Promise<ApprovalPolicyOverrideDTO> {
  assertPlatformPolicyAdmin(session);

  if (
    (body.aiMaxAutomationMode !== null || body.aiFullAutoAllowCritical === false) &&
    !sessionHasPermission(session, "ai:ops:manage")
  ) {
    throw new ForbiddenError(t("backend.approvalOverride.aiOpsManageRequiredCreate"));
  }

  let teamName: string | null = null;
  if (body.teamId) {
    const team = await prisma.team.findFirst({
      where: { id: body.teamId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!team) {
      throw new ValidationError("customer_not_found", { code: "customer_not_found" });
    }
    teamName = team.name;
  }

  const scopeKey = buildApprovalOverrideScopeKey(body.teamId, body.serverTag);
  const platform = await getApprovalPolicySettings({ fresh: true });
  if (
    !body.teamId &&
    body.deployApprovalPolicy !== null &&
    overrideRelaxes(
      {
        id: "draft",
        version: 1,
        teamId: null,
        serverTag: body.serverTag,
        commandApprovalPolicy: body.commandApprovalPolicy,
        aiCommandApprovalPolicy: body.aiCommandApprovalPolicy,
        deployApprovalPolicy: body.deployApprovalPolicy,
        aiMaxAutomationMode: body.aiMaxAutomationMode,
        aiFullAutoAllowCritical: body.aiFullAutoAllowCritical,
      },
      platform,
    ).includes("deployApprovalPolicy")
  ) {
    throw new ValidationError(t("backend.approvalOverride.tagNoDeployRelax"), { code: "tag_no_deploy_relax" });
  }

  const createData = {
    scopeKey,
    teamId: body.teamId,
    serverTag: body.serverTag,
    commandApprovalPolicy: body.commandApprovalPolicy,
    aiCommandApprovalPolicy: body.aiCommandApprovalPolicy,
    deployApprovalPolicy: body.deployApprovalPolicy,
    aiMaxAutomationMode: body.aiMaxAutomationMode,
    aiFullAutoAllowCritical: body.aiFullAutoAllowCritical,
    description: body.description || null,
    enabled: body.enabled,
    version: 1,
    createdById: session.userId,
    updatedById: session.userId,
  };

  let created;
  try {
    const runCreate = async (db: Pick<typeof prisma, "approvalPolicyOverride">) => {
      const count = await db.approvalPolicyOverride.count();
      if (count >= MAX_LOADED_POLICY_OVERRIDES) {
        throw new ValidationError("rule_limit_reached", { code: "rule_limit_reached" });
      }
      return db.approvalPolicyOverride.create({ data: createData });
    };
    created =
      typeof prisma.$transaction === "function"
        ? await prisma.$transaction(async (tx) => {
            await lockForTransaction(tx, "approval-policy-override", "create");
            return runCreate(tx);
          })
        : await runCreate(prisma);
  } catch (error) {
    if (prismaErrorCode(error) === "P2002") throw new ConflictError(APPROVAL_OVERRIDE_CONFLICT.scope);
    throw error;
  }

  invalidateApprovalPolicyOverrideCache();

  const relaxes = overrideRelaxes(toRule(created), platform);
  await auditUserAction(
    session.userId,
    "settings.approval_override.create",
    {
      id: created.id,
      scopeKey: created.scopeKey,
      before: null,
      after: {
        teamId: created.teamId,
        serverTag: created.serverTag,
        commandApprovalPolicy: created.commandApprovalPolicy,
        aiCommandApprovalPolicy: created.aiCommandApprovalPolicy,
        deployApprovalPolicy: created.deployApprovalPolicy,
        aiMaxAutomationMode: created.aiMaxAutomationMode,
        aiFullAutoAllowCritical: created.aiFullAutoAllowCritical,
        enabled: created.enabled,
      },
      relaxes,
    },
    relaxes.length > 0 ? "WARNING" : "INFO",
    created.teamId,
  );

  const teamsById = new Map<string, { name: string; deleted: boolean }>();
  if (created.teamId && teamName) {
    teamsById.set(created.teamId, { name: teamName, deleted: false });
  }
  return toDto(created, platform, teamsById);
}

export async function updateApprovalPolicyOverride(
  id: string,
  body: ApprovalPolicyOverrideBody & { expectedVersion: number },
  session: SessionPayload,
): Promise<ApprovalPolicyOverrideDTO> {
  assertPlatformPolicyAdmin(session);

  const existing = await prisma.approvalPolicyOverride.findUnique({ where: { id } });
  if (!existing) {
    throw new NotFoundError(t("backend.approvalOverride.notFound"));
  }

  const hasExistingAiFields =
    existing.aiMaxAutomationMode !== null || existing.aiFullAutoAllowCritical === false;
  const aiFieldsTouched =
    body.aiMaxAutomationMode !== existing.aiMaxAutomationMode ||
    body.aiFullAutoAllowCritical !== (existing.aiFullAutoAllowCritical === false ? false : null) ||
    (hasExistingAiFields &&
      (body.enabled !== existing.enabled ||
        body.teamId !== existing.teamId ||
        body.serverTag !== existing.serverTag));
  if (aiFieldsTouched && !sessionHasPermission(session, "ai:ops:manage")) {
    throw new ForbiddenError(t("backend.approvalOverride.aiOpsManageRequiredUpdate"));
  }

  let teamInfo: { name: string; deleted: boolean } | null = null;
  if (body.teamId) {
    const team = await prisma.team.findUnique({
      where: { id: body.teamId },
      select: { id: true, name: true, deletedAt: true },
    });
    if (!team || (body.teamId !== existing.teamId && team.deletedAt !== null)) {
      throw new ValidationError("customer_not_found", { code: "customer_not_found" });
    }
    teamInfo = { name: team.name, deleted: team.deletedAt !== null };
  }

  const scopeKey = buildApprovalOverrideScopeKey(body.teamId, body.serverTag);
  const platform = await getApprovalPolicySettings({ fresh: true });
  if (
    !body.teamId &&
    body.deployApprovalPolicy !== null &&
    overrideRelaxes(
      {
        id: "draft",
        version: 1,
        teamId: null,
        serverTag: body.serverTag,
        commandApprovalPolicy: body.commandApprovalPolicy,
        aiCommandApprovalPolicy: body.aiCommandApprovalPolicy,
        deployApprovalPolicy: body.deployApprovalPolicy,
        aiMaxAutomationMode: body.aiMaxAutomationMode,
        aiFullAutoAllowCritical: body.aiFullAutoAllowCritical,
      },
      platform,
    ).includes("deployApprovalPolicy")
  ) {
    throw new ValidationError(t("backend.approvalOverride.tagNoDeployRelax"), { code: "tag_no_deploy_relax" });
  }

  let updatedCount: number;
  try {
    const result = await prisma.approvalPolicyOverride.updateMany({
      where: { id, version: body.expectedVersion },
      data: {
        scopeKey,
        teamId: body.teamId,
        serverTag: body.serverTag,
        commandApprovalPolicy: body.commandApprovalPolicy,
        aiCommandApprovalPolicy: body.aiCommandApprovalPolicy,
        deployApprovalPolicy: body.deployApprovalPolicy,
        aiMaxAutomationMode: body.aiMaxAutomationMode,
        aiFullAutoAllowCritical: body.aiFullAutoAllowCritical,
        description: body.description || null,
        enabled: body.enabled,
        version: { increment: 1 },
        updatedById: session.userId,
      },
    });
    updatedCount = result.count;
  } catch (error) {
    if (prismaErrorCode(error) === "P2002") throw new ConflictError(APPROVAL_OVERRIDE_CONFLICT.scope);
    throw error;
  }

  if (updatedCount === 0) {
    throw new ConflictError(APPROVAL_OVERRIDE_CONFLICT.version);
  }

  const updated = await prisma.approvalPolicyOverride.findUniqueOrThrow({ where: { id } });
  invalidateApprovalPolicyOverrideCache();

  const relaxes = overrideRelaxes(toRule(updated), platform);
  const disabledTightening =
    existing.enabled && !updated.enabled && isTighteningRule(toRule(existing), platform);

  await auditUserAction(
    session.userId,
    "settings.approval_override.update",
    {
      id: updated.id,
      scopeKey: updated.scopeKey,
      before: {
        teamId: existing.teamId,
        serverTag: existing.serverTag,
        commandApprovalPolicy: existing.commandApprovalPolicy,
        aiCommandApprovalPolicy: existing.aiCommandApprovalPolicy,
        deployApprovalPolicy: existing.deployApprovalPolicy,
        aiMaxAutomationMode: existing.aiMaxAutomationMode,
        aiFullAutoAllowCritical: existing.aiFullAutoAllowCritical,
        enabled: existing.enabled,
        version: existing.version,
      },
      after: {
        teamId: updated.teamId,
        serverTag: updated.serverTag,
        commandApprovalPolicy: updated.commandApprovalPolicy,
        aiCommandApprovalPolicy: updated.aiCommandApprovalPolicy,
        deployApprovalPolicy: updated.deployApprovalPolicy,
        aiMaxAutomationMode: updated.aiMaxAutomationMode,
        aiFullAutoAllowCritical: updated.aiFullAutoAllowCritical,
        enabled: updated.enabled,
        version: updated.version,
      },
      relaxes,
    },
    relaxes.length > 0 || disabledTightening ? "WARNING" : "INFO",
    updated.teamId,
  );

  const teamsById = new Map<string, { name: string; deleted: boolean }>();
  if (updated.teamId && teamInfo) {
    teamsById.set(updated.teamId, teamInfo);
  }
  return toDto(updated, platform, teamsById);
}

export async function deleteApprovalPolicyOverride(
  id: string,
  expectedVersion: number,
  session: SessionPayload,
): Promise<{ deleted: true; id: string }> {
  assertPlatformPolicyAdmin(session);

  const existing = await prisma.approvalPolicyOverride.findUnique({ where: { id } });
  if (!existing) {
    throw new NotFoundError(t("backend.approvalOverride.notFound"));
  }

  const hasAiFields =
    existing.aiMaxAutomationMode !== null || existing.aiFullAutoAllowCritical === false;
  if (hasAiFields && !sessionHasPermission(session, "ai:ops:manage")) {
    throw new ForbiddenError(t("backend.approvalOverride.aiOpsManageRequiredDelete"));
  }

  const deleted = await prisma.approvalPolicyOverride.deleteMany({
    where: { id, version: expectedVersion },
  });
  if (deleted.count === 0) {
    throw new ConflictError(APPROVAL_OVERRIDE_CONFLICT.version);
  }

  invalidateApprovalPolicyOverrideCache();

  const platform = await getApprovalPolicySettings({ fresh: true });
  const wasTightening = existing.enabled && isTighteningRule(toRule(existing), platform);

  await auditUserAction(
    session.userId,
    "settings.approval_override.delete",
    {
      id: existing.id,
      scopeKey: existing.scopeKey,
      before: {
        teamId: existing.teamId,
        serverTag: existing.serverTag,
        commandApprovalPolicy: existing.commandApprovalPolicy,
        aiCommandApprovalPolicy: existing.aiCommandApprovalPolicy,
        deployApprovalPolicy: existing.deployApprovalPolicy,
        aiMaxAutomationMode: existing.aiMaxAutomationMode,
        aiFullAutoAllowCritical: existing.aiFullAutoAllowCritical,
        enabled: existing.enabled,
        version: existing.version,
      },
      after: null,
      relaxes: [],
    },
    wasTightening ? "WARNING" : "INFO",
    existing.teamId,
  );

  return { deleted: true, id };
}

export async function resolveApprovalPolicyPreviewForAdmin(
  serverIds: string[],
  session: SessionPayload,
) {
  assertPlatformPolicyAdmin(session);
  const uniqueIds = Array.from(new Set(serverIds.map((id) => id.trim()).filter(Boolean)));
  const servers = await prisma.server.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      name: true,
      host: true,
      teamId: true,
      policyTags: true,
      team: { select: { name: true } },
    },
  });
  const byId = new Map(servers.map((server) => [server.id, server]));
  const ordered = uniqueIds
    .map((id) => byId.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row));

  const resolution = await getScopedApprovalPolicies({
    targets: ordered.map((server) => ({
      serverId: server.id,
      teamId: server.teamId,
      policyTags: server.policyTags,
    })),
    fresh: true,
  });

  return {
    ...resolution,
    servers: ordered.map((server) => ({
      id: server.id,
      name: server.name,
      host: server.host,
      teamId: server.teamId,
      teamName: server.team?.name ?? null,
      policyTags: server.policyTags,
    })),
  };
}
