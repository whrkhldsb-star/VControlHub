/**
 * 系统配置导入服务 — 真实导入模块（事务性 upsert）。
 *
 * 按依赖顺序事务性 upsert，支持 dryRun 预览（不写入）。
 * 敏感字段（passwordHash/privateKey/apiKey 等）在导出时已置 null，
 * 导入后需用户手动重新设置。
 *
 * 原始 1,104 行文件已按域拆分为：
 *   - import-executors-helpers        — 共享类型与工具函数
 *   - import-executors-rbac           — 权限/角色/用户域
 *   - import-executors-infrastructure — SSH密钥/服务器/存储域
 *   - import-executors-automation     — 命令模板/快捷服务/Playbook/告警域
 *   - import-executors-config         — 设置/AI提供者/公告/代码片段域
 *
 * 本文件为 barrel re-export + executeImport 编排函数。
 *
 * 每张表使用 batch findMany + createMany + per-record update
 * 替代 N 次 per-record findUnique + create。
 * N findUnique + N create → 1 findMany + 1 createMany + M updates（M = 已存在数）。
 *
 * 依赖顺序（导入前先按业务键对齐 ID，见 import-id-alignment）：
 *  Permission → Role → RolePermission
 *  → Team → IdentityTemplate
 *  → User → UserRole → TeamMember
 *  → SshKey → Server → UserServerAccess
 *  → StorageNode → UserStorageAccess
 *  → CommandTemplate → QuickService → Playbook → AlertRule
 *  → Setting → AiProvider → Announcement → Snippet
 */

// ── Barrel re-exports ───────────────────────────────────
export {
  creatorResolver, idsPresent, parseBigInt, parseDate, upsertById, upsertByIdWithSecondaryUnique,
  type Counts, type ImportResult, type Tx,
} from "./import-executors-helpers";
export {
  assertImportHasActiveAdmin, importPermissions, importRolePermissions, importRoles, importUserRoles,
  importUsers, projectImportedLogin, type ImportedLoginState,
} from "./import-executors-rbac";
export {
  alignStorageNodeCustomer, importServers, importSshKeys, importStorageNodes, importUserStorageAccess,
} from "./import-executors-infrastructure";
export {
  importAlertRules, importCommandTemplates, importPlaybooks, importQuickServices,
  playbookStepReferences, scopedPlaybooks, writableCommandTemplates,
} from "./import-executors-automation";
export {
  announcementDates, assertImportedTurnstileAccepted, importAiProviders, importAnnouncements,
  importApprovalPolicyOverrides, importSettings, importSnippets, plannedTurnstileSettings, planSettings,
} from "./import-executors-config";
export { importIdentityTemplates, importTeamMembers, importTeams, importUserServerAccess } from "./import-executors-tenancy";
export { safeImportFailureReason } from "./import-failure";

// ── executeImport 编排函数 ───────────────────────────────

import { acquireAdvisoryLock, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { lockSettingBindings, relatedSettingKeys } from "@/lib/settings/bindings";
import { readStoredSecret, rememberSaved } from "@/lib/settings/service";
import { effectiveTurnstilePair, TURNSTILE_KEYS, withTurnstileRecheck, type VerifyTurnstilePair } from "@/lib/settings/turnstile";
import { invalidateApprovalPolicyOverrideCache } from "@/lib/command/approval-policy-settings";
import { parseImportFile, type ExportFile, type ImportOptions } from "@/lib/system/config-schema";
import type { Counts, ImportResult, Tx } from "./import-executors-helpers";
import { ProviderDefaultBusy } from "./import-config-plan";
import {
  assertImportHasActiveAdmin,
  importPermissions,
  importRoles,
  importRolePermissions,
  importUsers,
  importUserRoles,
} from "./import-executors-rbac";
import {
  importSshKeys,
  importServers,
  importStorageNodes,
  importUserStorageAccess,
} from "./import-executors-infrastructure";
import {
  importCommandTemplates,
  importQuickServices,
  importPlaybooks,
  importAlertRules,
} from "./import-executors-automation";
import {
  assertImportedTurnstileAccepted,
  planSettings,
  importSettings,
  importApprovalPolicyOverrides,
  importAiProviders,
  importAnnouncements,
  importSnippets,
} from "./import-executors-config";
import { importIdentityTemplates, importTeamMembers, importTeams, importUserServerAccess } from "./import-executors-tenancy";
import { alignImportIds, findMissingTeamIds } from "./import-id-alignment";
import { assertImportActor } from "./import-actor";
import type { SessionPayload } from "@/lib/auth/session";
import { AuthError, ForbiddenError, ValidationError } from "@/lib/errors";
import { safeImportFailureReason } from "./import-failure";
import { createLogger } from "@/lib/logging";
import { t as translate } from "@/lib/i18n/service-translations";

const importLogger = createLogger("system-import");

function isSerializationConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  if (candidate.code === "P2034" || candidate.code === "40001" || candidate.meta?.code === "40001") return true;
  // The pg adapter reports SQLSTATE 40001/40P01 from a raw row lock (the
  // actor and administrator checks) as a P2010: retry it on a fresh snapshot.
  const sqlState = candidate.meta?.driverAdapterError?.cause?.originalCode;
  return candidate.code === "P2010" && (sqlState === "40001" || sqlState === "40P01");
}

/**
 * 按依赖顺序事务性导入所有配置表。
 * 整个导入在一个 Prisma 事务中完成，任一步骤失败则全部回滚。
 *
 * `actor` is the verified session of the administrator running the import. It
 * is proved again inside every transaction attempt, retries included, before
 * any row is written (see import-actor); a rejected actor is thrown as the
 * AuthError/ForbiddenError it is, not reported as an import failure. Without
 * an actor nothing is written: the import is refused the same way.
 */
export async function executeImport(
  file: ExportFile,
  options: ImportOptions,
  actor?: SessionPayload,
): Promise<ImportResult> {
  // Large multi-table imports easily exceed Prisma's default 5s interactive
  // transaction timeout (P2028). Give operators a realistic window.
  let stage: keyof ExportFile["tables"] | "validation" | "transaction" = "validation";
  let actorRejection: unknown = null;
  const write = async (tx: Tx, verify: VerifyTurnstilePair) => {
    const counts: Counts = { created: 0, updated: 0, skipped: 0 };
    // LOCK is a utility command and precedes the first snapshot-taking SELECT.
    // An ordinary provider writer can otherwise commit a new default between
    // our serializable snapshot and its owner's advisory lock. Its new row
    // would then be invisible to the demotion, even after we acquired the lock.
    if (file.tables.aiProviders.some((row) => row.isDefault)) {
      await tx.$executeRaw`LOCK TABLE ai_providers IN SHARE ROW EXCLUSIVE MODE`;
    }
    const related = relatedSettingKeys(options.importSettings ? file.tables.settings.map((row) => row.key) : []);
    if (related.size) await lockSettingBindings(tx);
    await lockForTransaction(tx, "user-admin-invariant", "global");
    // Account changes take the same advisory lock before the user rows, so the
    // actor's row and role grant are locked here, in that order, on every
    // attempt: a demotion, disable, credential reset or sign-out that won the
    // race is seen (or fails this snapshot and is seen by the retry).
    try {
      await assertImportActor(tx, actor);
    } catch (error) {
      if (error instanceof AuthError || error instanceof ForbiddenError) actorRejection = error;
      throw error;
    }
    // Check the exact write plan before touching any table. The settings
    // lock covers missing keys too, so this same plan is safe to apply later.
    stage = "settings";
    const prepared = TURNSTILE_KEYS.some((key) => related.has(key))
      ? await planSettings(tx, file.tables.settings, options, file.exportMode) : undefined;
    if (prepared) verify(effectiveTurnstilePair(prepared.current, prepared.writes, readStoredSecret));

    // 0. Take this instance's ids for objects it already has under the same
    //    business key, and refuse references to customers that exist nowhere.
    stage = "users";
    const t = await alignImportIds(tx, file.tables, options.overwriteExisting);
    stage = "teams";
    const missingTeams = await findMissingTeamIds(tx, t, options.overwriteExisting);
    if (missingTeams.length > 0) {
      throw new ValidationError(translate("backend.system.importMissingCustomers", { ids: missingTeams.slice(0, 5).join(", "), count: missingTeams.length }));
    }
    stage = "permissions";
    await importPermissions(tx, t, options, counts);
    stage = "roles";
    await importRoles(tx, t, options, counts);
    stage = "rolePermissions";
    await importRolePermissions(tx, t, options, counts);
    stage = "teams";
    await importTeams(tx, t, options, counts);
    stage = "identityTemplates";
    await importIdentityTemplates(tx, t, options, counts);
    stage = "users";
    await importUsers(tx, t, options, counts, file.exportMode);
    stage = "userRoles";
    await importUserRoles(tx, t, options, counts);
    stage = "teamMembers";
    await importTeamMembers(tx, t, options, counts);
    stage = "sshKeys";
    await importSshKeys(tx, t, options, counts, file.exportMode);
    stage = "servers";
    await importServers(tx, t, options, counts, file.exportMode);
    stage = "userServerAccess";
    await importUserServerAccess(tx, t, options, counts);
    stage = "storageNodes";
    await importStorageNodes(tx, t, options, counts, file.exportMode);
    stage = "userStorageAccess";
    await importUserStorageAccess(tx, t, options, counts);
    stage = "commandTemplates";
    await importCommandTemplates(tx, t, options, counts);
    stage = "quickServices";
    await importQuickServices(tx, t, options, counts, file.exportMode);
    stage = "playbooks";
    await importPlaybooks(tx, t, options, counts, file.exportMode);
    stage = "alertRules";
    await importAlertRules(tx, t, options, counts, file.exportMode);
    stage = "settings";
    const settings = await importSettings(tx, t, options, counts, file.exportMode, prepared);
    stage = "approvalPolicyOverrides";
    const touchedOverrides = await importApprovalPolicyOverrides(tx, t, options, counts);
    stage = "aiProviders";
    await importAiProviders(tx, t, options, counts, file.exportMode);
    stage = "announcements";
    await importAnnouncements(tx, t, options, counts);
    stage = "snippets";
    await importSnippets(tx, t, options, counts);
    stage = "users";
    await assertImportHasActiveAdmin(tx);
    return { counts, settings, touchedOverrides };
  };

  try {
    file = parseImportFile(file);
    stage = "settings";
    const pair = await assertImportedTurnstileAccepted(prisma, file.tables.settings, options, file.exportMode);
    // Acquire the AI Ops settings advisory lock OUTSIDE the Serializable transaction
    // whenever the import can mutate `ai.ops.*` settings or `ai_providers`:
    //   1) `Serializable` takes its snapshot on the first SELECT, so waiting on a
    //      transaction-level advisory lock inside the tx would see a stale snapshot.
    //   2) Acquiring `ai-ops-settings` before `LOCK TABLE ai_providers` matches
    //      `action-executor.ts` (`ai-ops-settings` -> `jobs` -> `ai_providers`),
    //      preventing lock-order inversions while serializing mode/provider switches.
    const needsAiOpsLock =
      (options.importSettings && file.tables.settings.some((row) => row.key.startsWith("ai.ops.")))
      || file.tables.aiProviders.length > 0;
    return await withTurnstileRecheck({ pair, rejected: false }, async (verify) => {
      stage = "transaction";
      const releaseAiOpsLock = needsAiOpsLock ? await acquireAdvisoryLock("ai-ops-settings", "global") : null;
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            const { counts, settings, touchedOverrides } = await prisma.$transaction((tx) => write(tx, verify), { timeout: 120_000, maxWait: 20_000, isolationLevel: "Serializable" });
            rememberSaved(settings);
            if (touchedOverrides) invalidateApprovalPolicyOverrideCache();
            return { ...counts, settingsWritten: settings.length, errors: [] };
          } catch (error) {
            if (error instanceof ProviderDefaultBusy && attempt < 3) {
              // Let the normal editor commit before taking the next import snapshot.
              await prisma.$transaction((tx) => lockForTransaction(tx, "ai-provider-default", error.owner), { timeout: 120_000 });
              continue;
            }
            if (isSerializationConflict(error) && attempt < 3) {
              continue;
            }
            throw error;
          }
        }
      } finally {
        await releaseAiOpsLock?.();
      }
    });
  } catch (error) {
    // Not an import failure: the administrator may no longer run it at all.
    if (actorRejection !== null && error === actorRejection) throw error;
    importLogger.error("System configuration import failed and rolled back", {
      stage,
      error: error instanceof Error ? error.message : String(error),
    });
    const tables = file && typeof file === "object" && file.tables && typeof file.tables === "object" ? file.tables : null;
    const skipped = tables
      ? Object.values(tables).reduce((total, rows) => total + (Array.isArray(rows) ? rows.length : 0), 0)
      : 0;
    const reason = safeImportFailureReason(error);
    return {
      created: 0, updated: 0, skipped, errors: [`IMPORT_FAILED.${stage}`], rolledBack: true,
      // Which step stopped the import, and why when that is safe to say: "rolled back" alone left the
      // administrator guessing which of twenty tables to look at.
      failure: { stage, ...(reason ? { reason } : {}) },
    };
  }
}
