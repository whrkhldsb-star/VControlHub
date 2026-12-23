/**
 * Playbook service — CRUD + chain execution entry point.
 *
 * Pattern mirrors `command-template/service.ts`: thin Prisma wrapper that
 * returns narrowed `PlaybookRecord` / `PlaybookRunRecord` shapes so callers
 * (UI, API routes, executor) never have to re-parse the `triggerConfig`
 * or `steps` JSON columns.
 */

import { Prisma } from "@prisma/client";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import {
  activeCustomerTeamWhere,
  isGlobalTeamManager,
  liveCustomerRowsWhere,
  lockLiveCustomer,
  teamCreateDataForServers,
  type TeamSession,
} from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { toJsonValue } from "@/lib/db/json";
import { BusinessError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { creatorSelect, getPlaybookDefinition, narrowPlaybook, projectPlaybook } from "./definition-queries";
import { PLAYBOOK_RUN_PERMISSION } from "./permissions";
import { reconcileTerminalPlaybookJobs } from "./run-service";
import type { CreatePlaybookInput, UpdatePlaybookInput } from "./schema";
import { assertPlaybookCommandStepsInScope, assertPlaybookStepsInScope, playbookServerIds } from "./step-scope";
import {
  assertValidPlaybookTriggerConfig,
  computeNextPlaybookCronRun,
  cronExpressionKey,
  isCronTriggerConfig,
  isMetricTriggerConfig,
} from "./trigger-utils";
import type { PlaybookStep, TriggerConfig, TriggerType } from "./types";

export { getPlaybook, listPlaybooks } from "./definition-queries";
export {
  cancelPlaybookRun,
  getPlaybookRun,
  listPlaybookRuns,
  listRecentPlaybookRunsForPlaybooks,
  reconcileTerminalPlaybookJobs,
  runPlaybook,
} from "./run-service";
export { assertPlaybookCommandStepsInScope } from "./step-scope";

function validateTriggerConfig(type: TriggerType, config: TriggerConfig): TriggerConfig {
  try {
    assertValidPlaybookTriggerConfig(type, config);
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : String(error));
  }
  if (type === "manual") return {};
  if (type === "cron" && isCronTriggerConfig(config)) return { expression: cronExpressionKey(config.expression) };
  return config;
}

function nextRunForDefinition(type: TriggerType, config: TriggerConfig, enabled: boolean): Date | null {
  if (!enabled || type !== "cron" || !isCronTriggerConfig(config)) return null;
  try {
    return computeNextPlaybookCronRun(config.expression);
  } catch (error) {
    // An accepted expression still needs an actual occurrence before it can be enabled.
    throw new ValidationError(error instanceof Error ? error.message : String(error));
  }
}

export async function createPlaybook(
  input: CreatePlaybookInput,
  createdById: string,
  session?: TeamSession | null,
) {
  // Cron and metric triggers fire by themselves once enabled, as the owner. A manual playbook only runs when
  // someone holding playbook:run starts it, so saving one enabled starts nothing.
  if (input.enabled && input.triggerType !== "manual" && session && !sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION)) {
    throw new ForbiddenError(t("backend.playbook.triggerChangeRequiresRun"));
  }
  const steps = input.steps as PlaybookStep[];
  const teamData = session ? await teamCreateDataForServers(session, playbookServerIds(steps)) : {};
  await assertPlaybookStepsInScope(steps, teamData.teamId ?? null, session);
  const triggerConfig = validateTriggerConfig(input.triggerType, input.triggerConfig);
  const nextRunAt = nextRunForDefinition(input.triggerType, triggerConfig, input.enabled);
  const row = await prisma.$transaction(async tx => {
    if (teamData.teamId) await lockLiveCustomer(tx, teamData.teamId);
    return tx.playbook.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        triggerType: input.triggerType,
        triggerConfig: toJsonValue(triggerConfig),
        steps: toJsonValue(input.steps),
        chainRetry: input.chainRetry,
        enabled: input.enabled,
        nextRunAt,
        createdById,
        ...teamData,
      },
      include: { creator: { select: creatorSelect } },
    });
  });
  const narrowed = narrowPlaybook(row);
  // Stamp the customer: an audit row left at `teamId: null` is treated as
  // shared/legacy data by `teamWhere` and shown to every tenant, and a playbook
  // name is tenant-authored content.
  await auditUserAction(
    createdById,
    "playbook.create",
    {
      playbookId: narrowed.id,
      name: narrowed.name,
      triggerType: narrowed.triggerType,
      stepCount: narrowed.steps.length,
      chainRetry: narrowed.chainRetry,
    },
    undefined,
    row.teamId ?? null,
  );
  return projectPlaybook(narrowed, session);
}

/** Key-order independent JSON (jsonb reorders object keys), for comparing stored and submitted steps. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameTriggerConfig(a: TriggerConfig, b: TriggerConfig) {
  // Neither a schedule nor a threshold on either side: two manual configurations.
  if (!isCronTriggerConfig(a) && !isMetricTriggerConfig(a) && !isCronTriggerConfig(b) && !isMetricTriggerConfig(b)) return true;
  if (isCronTriggerConfig(a) && isCronTriggerConfig(b)) return cronExpressionKey(a.expression) === cronExpressionKey(b.expression);
  return isMetricTriggerConfig(a) && isMetricTriggerConfig(b)
    && a.metric === b.metric && a.operator === b.operator && a.threshold === b.threshold;
}

async function hasAutomaticTrigger(db: Prisma.TransactionClient, id: string, triggerType: string): Promise<boolean> {
  // Imports and legacy rows can carry a manual trigger. Alert rules can still start those by id.
  if (triggerType !== "manual") return true;
  return Boolean(await db.alertRule.findFirst({ where: { playbookIds: { has: id } }, select: { id: true } }));
}

async function updatePlaybookWithoutRunPermission(tx: Prisma.TransactionClient, where: Prisma.PlaybookWhereInput, data: Prisma.PlaybookUncheckedUpdateManyInput) {
  // Legacy importers can write without the lifecycle lock. Recheck unattended triggers
  // on the same serializable snapshot as the restricted edit.
  const current = await tx.playbook.findFirst({ where, select: { id: true, enabled: true, triggerType: true } });
  if (!current) throw new NotFoundError(t("backend.playbook.notFound"));
  if (current.enabled && await hasAutomaticTrigger(tx, current.id, current.triggerType)) {
    throw new ForbiddenError(t("backend.playbook.triggerChangeRequiresRun"));
  }
  return tx.playbook.updateMany({ where, data });
}

export async function updatePlaybook(
  input: UpdatePlaybookInput,
  updatedById: string,
  session?: TeamSession | null,
) {
  const { id, ...rest } = input;
  const releaseLock = await acquireAdvisoryLock("playbook-lifecycle", id);
  let narrowed: ReturnType<typeof narrowPlaybook>;
  try {
    const existing = await getPlaybookDefinition(id, session);
    if (!existing) throw new NotFoundError(t("backend.playbook.notFound"));
    const effectiveTriggerType = rest.triggerType ?? existing.triggerType;
    const effectiveTriggerConfig = (rest.triggerConfig ?? existing.triggerConfig) as TriggerConfig;
    const effectiveEnabled = rest.enabled ?? existing.enabled;
    const triggerProvided = rest.triggerType !== undefined || rest.triggerConfig !== undefined;
    // A manual playbook has no configuration to compare: only the type decides whether its trigger changed.
    const triggerChanged = triggerProvided && (effectiveTriggerType !== existing.triggerType
      || (effectiveTriggerType !== "manual" && !sameTriggerConfig(effectiveTriggerConfig, existing.triggerConfig)));
    const schedulingChanged = triggerChanged || rest.enabled !== undefined || rest.chainRetry !== undefined;
    const lacksRun = session && !sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION);
    // Unattended runs use the owner's authority, including when the caller only edits the steps.
    if (session && (schedulingChanged || (effectiveEnabled && await hasAutomaticTrigger(prisma, id, effectiveTriggerType)))) {
      if (lacksRun) {
        throw new ForbiddenError(t("backend.playbook.triggerChangeRequiresRun"));
      }
      if (rest.steps === undefined) await assertPlaybookCommandStepsInScope(existing.steps, session);
    }
    if (rest.steps !== undefined) {
      await assertPlaybookStepsInScope(rest.steps as PlaybookStep[], existing.teamId, session);
    }
    // Taking a playbook over makes its runs act as the claimer. It is meant for an orphaned one; a live
    // owner's playbook only changes hands through a platform administrator.
    if (rest.claimOwnership && session && !sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION)) throw new ForbiddenError(t("backend.playbook.triggerChangeRequiresRun"));
    if (rest.claimOwnership && session && !isGlobalTeamManager(session) && existing.createdById !== session.userId) {
      if (existing.ownerActive) throw new ForbiddenError(t("backend.playbook.claimRequiresAdmin"));
    }
    // Even a same-expression save can repair a parked revision. Validate before removing its marker;
    // an invalid save or re-enable must leave the stored definition and its parked state together.
    const retryParkedCron = (triggerProvided || rest.enabled === true) && effectiveTriggerType === "cron"
      && isCronTriggerConfig(existing.triggerConfig) && existing.triggerConfig.parkedCronExpression !== undefined;
    const normalizedTriggerConfig = triggerProvided || (rest.enabled === true && effectiveTriggerType === "cron")
      ? validateTriggerConfig(effectiveTriggerType, effectiveTriggerConfig) : effectiveTriggerConfig;
    const data: Prisma.PlaybookUncheckedUpdateManyInput = {};
    if (rest.name !== undefined) data.name = rest.name;
    // A playbook whose creator is gone runs as nobody; an administrator takes it over.
    if (rest.claimOwnership) data.createdById = updatedById;
    // Unattended runs act as createdById. Whoever rewrites what runs (steps) or when it fires (trigger) becomes
    // that account, as updateScheduledTask does: runs then re-verify the editor's own live permissions, and an
    // editor without playbook:run leaves the playbook ownerless until a runner claims it.
    const stepsChanged = rest.steps !== undefined && stableJson(rest.steps) !== stableJson(existing.steps);
    if ((stepsChanged || triggerChanged) && updatedById && updatedById !== existing.createdById) {
      data.createdById = updatedById;
    }
    if (rest.description !== undefined) data.description = rest.description;
    if (rest.triggerType !== undefined) data.triggerType = rest.triggerType;
    // Switching to manual drops the old schedule or threshold even when no configuration was sent with it.
    if (rest.triggerConfig !== undefined || retryParkedCron || (triggerChanged && effectiveTriggerType === "manual")) {
      data.triggerConfig = toJsonValue(normalizedTriggerConfig);
    }
    if (rest.steps !== undefined) {
      data.steps = toJsonValue(rest.steps);
    }
    if (rest.chainRetry !== undefined) data.chainRetry = rest.chainRetry;
    if (rest.enabled !== undefined) data.enabled = rest.enabled;
    if (triggerChanged || rest.enabled !== undefined || retryParkedCron) {
      data.nextRunAt = nextRunForDefinition(effectiveTriggerType, normalizedTriggerConfig, effectiveEnabled);
    }
    if (triggerChanged) data.metricMatchState = Prisma.DbNull;
    const where = { id, ...(session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere()), teamId: existing.teamId, updatedAt: existing.updatedAt };
    const updated = await prisma.$transaction(async tx => {
      if (existing.teamId) await lockLiveCustomer(tx, existing.teamId);
      return lacksRun ? updatePlaybookWithoutRunPermission(tx, where, data) : tx.playbook.updateMany({ where, data });
    }, { isolationLevel: "Serializable" });
    if (updated.count === 0) throw new NotFoundError(t("backend.playbook.notFound"));
    const row = await getPlaybookDefinition(id, session);
    if (!row || row.teamId !== existing.teamId) throw new NotFoundError(t("backend.playbook.notFound"));
    narrowed = row;
  } finally {
    await releaseLock();
  }
  await auditUserAction(
    updatedById,
    "playbook.update",
    {
      playbookId: narrowed.id,
      name: narrowed.name,
      enabled: narrowed.enabled,
      stepCount: narrowed.steps.length,
    },
    undefined,
    narrowed.teamId,
  );
  return projectPlaybook(narrowed, session);
}

export async function deletePlaybook(
  id: string,
  deletedById: string,
  session?: TeamSession | null,
): Promise<void> {
  const releaseLock = await acquireAdvisoryLock("playbook-lifecycle", id);
  let auditTeamId: string | null;
  try {
    auditTeamId = await prisma.$transaction(async (tx) => {
      const where = { id, ...(session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere()) };
      const existing = await tx.playbook.findFirst({ where, select: { teamId: true } });
      if (!existing) throw new NotFoundError(t("backend.playbook.notFound"));
      if (existing.teamId) await lockLiveCustomer(tx, existing.teamId);
      await reconcileTerminalPlaybookJobs(tx, { playbookId: id });
      const activeRun = await tx.playbookRun.findFirst({
        where: { playbookId: id, status: { in: ["queued", "running"] } }, select: { id: true },
      });
      if (activeRun) throw new BusinessError(t("backend.playbook.cannotDeleteWhileRunning"));
      const deleted = await tx.playbook.deleteMany({ where: { ...where, teamId: existing.teamId } });
      if (!deleted.count) throw new NotFoundError(t("backend.playbook.notFound"));
      // Alert rules name their remediation playbooks by id, without a foreign
      // key: a deleted one stayed listed (and counted on the rule's card) and
      // every later fire tried to start it.
      await tx.$executeRaw`UPDATE "alert_rules" SET "playbookIds" = array_remove("playbookIds", ${id}) WHERE ${id} = ANY("playbookIds")`;
      return existing.teamId;
    });
  } finally {
    await releaseLock();
  }
  await auditUserAction(
    deletedById,
    "playbook.delete",
    { playbookId: id },
    undefined,
    auditTeamId,
  );
}
