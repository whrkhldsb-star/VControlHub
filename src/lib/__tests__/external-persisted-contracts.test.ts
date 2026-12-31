// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { HOSTED_TOOLS } from "../ai/hosted-tools";
import { PERMISSIONS } from "../auth/rbac";
import { abandonOrphanPendingJobs } from "../composition/maintenance-worker";
import { RUNTIME_SETTING_DEFINITIONS } from "../settings/runtime-definitions";
import { VALID_SETTING_KEYS } from "../settings/schema";

const jobs = vi.hoisted(() => ({ findMany: vi.fn(async (_args: { where: { OR: Array<{ type: { notIn?: string[] } }> } }) => []) }));
vi.mock("@/lib/db", () => ({ prisma: { job: jobs } }));

// Inspect source exports, not the generated catalogue, implicit OPTIONS or a running Next server.
const verbs = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
function routeMethods(file: string, source: string) {
  const names: string[] = [];
  for (const statement of ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements) {
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const item of clause.elements) if (!item.isTypeOnly) names.push(item.name.text);
      }
    } else if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isFunctionDeclaration(statement) && statement.name) names.push(statement.name.text);
      if (ts.isVariableStatement(statement)) {
        for (const { name } of statement.declarationList.declarations) if (ts.isIdentifier(name)) names.push(name.text);
      }
    }
  }
  return names.filter(name => verbs.has(name)).sort().join(",");
}

function externalRoutes() {
  const base = join(process.cwd(), "src/app/api");
  const agent: string[] = [], external: string[] = [];
  for (const file of readdirSync(base, { recursive: true, encoding: "utf8" })) {
    const path = `/api/${file.split(sep).join("/")}`;
    if (!path.endsWith("/route.ts")) continue;
    const source = readFileSync(join(base, file), "utf8");
    const isAgent = path.startsWith("/api/agent/v1/");
    // Include explicitly public and delegated handlers even when they use the wrapper for rate limiting.
    if (!isAgent && !/\/\/\s*guardMode:\s*(public|login|manual|delegated|bearer)\b/.test(source) && /\bwithApiRoute\s*[(<]/.test(source)) continue;
    (isAgent ? agent : external).push(`${path.slice(0, -"/route.ts".length)} ${routeMethods(file, source)}`);
  }
  return { agent: agent.sort(), external: external.sort() };
}

// Review additions explicitly. Removing or renaming a persisted spelling needs a migration/reader plan.
describe("external and persisted contracts", () => {
  it("keeps Agent v1 and external handler paths and exported methods", () => {
    expect(externalRoutes()).toMatchInlineSnapshot(`
      {
        "agent": [
          "/api/agent/v1/bootstrap GET",
          "/api/agent/v1/files POST",
          "/api/agent/v1/poll POST",
        ],
        "external": [
          "/api/auth/2fa/verify-login POST",
          "/api/docs/openapi.json GET",
          "/api/itsm/inbound/[connectionId] POST",
          "/api/login POST",
          "/api/mcp DELETE,GET,POST",
          "/api/servers/[id]/sftp/upload POST",
          "/api/share/[token] GET,HEAD,POST",
          "/api/share/[token]/files GET,HEAD",
          "/api/status/board GET",
          "/api/status/nodes/[publicId] GET",
          "/api/status/nodes/[publicId]/history GET",
          "/api/webdav/[storageNodeId]/[[...path]] DELETE,GET,HEAD,OPTIONS,POST,PUT",
        ],
      }
    `);
  });

  it("keeps the public keys of the settings", () => {
    const keys = [...VALID_SETTING_KEYS].sort();
    expect(keys).toMatchInlineSnapshot(`
      [
        "ai.commandApprovalPolicy",
        "ai.fullAutoAllowCritical",
        "ai.inlineWaitSeconds",
        "ai.knowledgeMaxResults",
        "ai.maxAutomationMode",
        "ai.maxFullAutoTtlMinutes",
        "ai.ops.mode",
        "ai.ops.provider",
        "alerts.defaultEscalationMinutes",
        "alerts.notifyMaxAttempts",
        "alerts.pushApprovals",
        "alerts.repeatPushLimit",
        "command.approvalPolicy",
        "command.maskOutputAtRest",
        "command.selfReview",
        "dashboard.layout.dragReorderEnabled",
        "deploy.approvalPolicy",
        "jobs.defaultMaxAttempts",
        "monitoring.capacityHorizonDays",
        "monitoring.capacityWindowHours",
        "monitoring.healthSampleIntervalMinutes",
        "monitoring.serviceWatchIntervalMinutes",
        "navigation.hiddenPages",
        "offsite.accessKeyId",
        "offsite.bucket",
        "offsite.compress",
        "offsite.dailyWindowHour",
        "offsite.enabled",
        "offsite.endpoint",
        "offsite.failureAlertRecipient",
        "offsite.pathPrefix",
        "offsite.provider",
        "offsite.region",
        "offsite.retentionDays",
        "offsite.secretAccessKey",
        "password.minLength",
        "password.requireNumber",
        "password.requireSpecial",
        "password.requireUppercase",
        "platform.defaultLocale",
        "platform.defaultTheme",
        "platform.logo",
        "platform.name",
        "qq.appId",
        "qq.appSecret",
        "qq.enabled",
        "qq.openId",
        "quickService.healthGateTimeoutMs",
        "rdp.webpImages",
        "retention.auditLogDays",
        "retention.healthSamplesDays",
        "retention.terminalJobsDays",
        "retention.trafficSnapshotsDays",
        "runtime.aiConversationListLimit",
        "runtime.aiProviderListLimit",
        "runtime.commandExecutionHeartbeatMs",
        "runtime.commandExecutionTimeoutMs",
        "runtime.commandOutputLimitBytes",
        "runtime.commandReconcileIntervalMs",
        "runtime.commandStaleRunningAfterMs",
        "runtime.operationTaskListLimit",
        "runtime.rdpIdleTimeoutSec",
        "runtime.rdpMaxSessionSec",
        "runtime.sftpSyncDirectoryTimeoutMs",
        "runtime.sshIdleTimeoutSec",
        "runtime.sshKeepaliveCountMax",
        "runtime.sshKeepaliveIntervalMs",
        "runtime.sshWsHeartbeatIntervalMs",
        "security.loginLockoutAccountFailures",
        "security.loginLockoutClientFailures",
        "security.loginLockoutMinutes",
        "security.rememberSessionTtlSeconds",
        "security.sshEnforceHostKeyPin",
        "security.turnstileSecretKey",
        "security.turnstileSiteKey",
        "session.timeout",
        "smtp.alertRecipients",
        "smtp.enabled",
        "smtp.from",
        "smtp.host",
        "smtp.pass",
        "smtp.port",
        "smtp.requireTls",
        "smtp.user",
        "storage.contentSearchMaxFileBytes",
        "storage.fileVersionKeep",
        "storage.fileVersionMaxBytes",
        "storage.uploadMaxBytes",
        "sync.targetAuthDefault",
        "telegram.botToken",
        "telegram.chatId",
        "telegram.enabled",
        "wechat.enabled",
        "wechat.key",
        "wechat.service",
      ]
    `);
  });

  it("keeps numeric runtime settings independently of the public allowlist", () => {
    expect(Object.keys(RUNTIME_SETTING_DEFINITIONS).sort()).toMatchInlineSnapshot(`
      [
        "ai.inlineWaitSeconds",
        "ai.knowledgeMaxResults",
        "alerts.defaultEscalationMinutes",
        "alerts.notifyMaxAttempts",
        "alerts.repeatPushLimit",
        "jobs.defaultMaxAttempts",
        "monitoring.capacityHorizonDays",
        "monitoring.capacityWindowHours",
        "monitoring.healthSampleIntervalMinutes",
        "monitoring.serviceWatchIntervalMinutes",
        "quickService.healthGateTimeoutMs",
        "retention.auditLogDays",
        "retention.healthSamplesDays",
        "retention.terminalJobsDays",
        "retention.trafficSnapshotsDays",
        "runtime.aiConversationListLimit",
        "runtime.aiProviderListLimit",
        "runtime.commandExecutionHeartbeatMs",
        "runtime.commandExecutionTimeoutMs",
        "runtime.commandOutputLimitBytes",
        "runtime.commandReconcileIntervalMs",
        "runtime.commandStaleRunningAfterMs",
        "runtime.operationTaskListLimit",
        "runtime.rdpIdleTimeoutSec",
        "runtime.rdpMaxSessionSec",
        "runtime.sftpSyncDirectoryTimeoutMs",
        "runtime.sshIdleTimeoutSec",
        "runtime.sshKeepaliveCountMax",
        "runtime.sshKeepaliveIntervalMs",
        "runtime.sshWsHeartbeatIntervalMs",
        "security.loginLockoutAccountFailures",
        "security.loginLockoutClientFailures",
        "security.loginLockoutMinutes",
        "security.rememberSessionTtlSeconds",
        "session.timeout",
        "storage.contentSearchMaxFileBytes",
        "storage.fileVersionKeep",
        "storage.fileVersionMaxBytes",
        "storage.uploadMaxBytes",
      ]
    `);
  });

  it("keeps the permission names stored in roles, identity templates and token scopes", () => {
    expect([...PERMISSIONS].sort()).toMatchInlineSnapshot(`
      [
        "ai:action:approve",
        "ai:action:auto",
        "ai:action:full-auto",
        "ai:chat",
        "ai:manage",
        "ai:ops:autonomous",
        "ai:ops:manage",
        "ai:ops:read",
        "announcement:manage",
        "api-token:manage",
        "audit:read",
        "backup:create",
        "backup:read",
        "backup:restore",
        "command:approve",
        "command:create",
        "command:execute",
        "command:read",
        "cost:manage",
        "cost:read",
        "deploy:export",
        "deploy:manage",
        "deploy:read",
        "deploy:run",
        "docker:manage",
        "health:read",
        "image:read",
        "image:write",
        "media:manage",
        "notification:manage",
        "playbook:manage",
        "playbook:read",
        "playbook:run",
        "role:manage",
        "server:read",
        "server:sftp:unrestricted",
        "server:ssh",
        "server:write",
        "share:create",
        "share:manage",
        "share:read",
        "snippet:manage",
        "storage:delete",
        "storage:manage-node",
        "storage:read",
        "storage:write",
        "task:read",
        "team:manage",
        "team:read",
        "ticket:create",
        "ticket:manage",
        "ticket:read",
        "user:manage",
        "user:read",
      ]
    `);
  });

  it("keeps hosted tool names, including the page-only rollback action", () => {
    expect(HOSTED_TOOLS.map(tool => tool.name).sort()).toMatchInlineSnapshot(`
      [
        "check_service_status",
        "create_automation_task",
        "deploy_docker",
        "execute_command",
        "get_command_result",
        "get_docker_logs",
        "get_server_diagnosis",
        "get_server_snapshot",
        "get_server_status",
        "list_backups",
        "list_command_templates",
        "list_docker_containers",
        "list_files",
        "list_recent_tasks",
        "list_scheduled_tasks",
        "list_servers",
        "list_services",
        "manage_cron",
        "modify_config",
        "patch_config",
        "query_traffic",
        "read_file",
        "read_server_logs",
        "read_service_log",
        "restart_service",
        "rollback_config",
        "run_playbook",
        "search_file_contents",
        "search_knowledge",
      ]
    `);
  });

  it("recognizes persisted job types, including historical spellings, in the orphan sweep", async () => {
    // Job.type is a free string. Run the wired sweep and observe the persisted type filter emitted by
    // job/orphan-pending.ts. Worker display IDs and lease presets are a different namespace.
    const schema = readFileSync(join(process.cwd(), "prisma/schema.prisma"), "utf8");
    expect(schema.match(/model Job\s*\{([^}]*)\}/)?.[1]).toMatch(/^\s*type\s+String\s*$/m);
    await abandonOrphanPendingJobs();
    const { where } = jobs.findMany.mock.lastCall![0];
    const types = where.OR.map((clause) => clause.type.notIn).find(Array.isArray);
    expect([...types!].sort()).toMatchInlineSnapshot(`
      [
        "ai-ops.scan",
        "ai.ops.scan",
        "alert.evaluate",
        "archive-extraction-intent",
        "backup-schedule.tick",
        "backup.create",
        "backup.drill",
        "backup.offsite-sync",
        "backup.retention",
        "command.execution",
        "command.maintenance",
        "cost.snapshot",
        "download.execute",
        "health.sample",
        "itsm.outbound",
        "job.maintenance",
        "media.scan",
        "operation-task.retention",
        "playbook.run",
        "playbook.trigger.tick",
        "quick_service.lifecycle",
        "scheduled-task.tick",
        "services.watch",
        "sftp.stale-inventory",
        "sftp.sync",
        "storage.file-operation",
        "storage.sftp-stale-inventory",
        "storage.sftp-sync",
        "sync.schedule",
        "sync.schedule.tick",
        "ticket.sla-escalate",
        "traffic.sample",
        "vps-backup-schedule.tick",
        "vps-backup.create",
      ]
    `);
  });
});
