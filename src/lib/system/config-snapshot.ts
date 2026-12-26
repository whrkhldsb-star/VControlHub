import { z } from "zod";
import { refineApprovalOverride } from "@/lib/command/approval-override-refinement";
import { MAX_SERVER_POLICY_TAGS, POLICY_TAG_REGEX } from "@/lib/command/approval-policy";
import { EXPORT_SCHEMA_VERSION } from "./config-format";

const byteCount = z.union([z.string(), z.int().nonnegative()]).nullable();
const roleSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
});

export const userExportSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string().nullable(),
  // passwordHash: null in standard mode, actual hash in full mode
  passwordHash: z.string().nullable(),
  status: z.string(),
  mustChangePassword: z.boolean(),
  twoFactorEnabled: z.boolean(),
  // twoFactorSecret: null in standard mode, actual secret in full mode
  twoFactorSecret: z.string().nullable(),
  /** Hashed 2FA recovery codes, full mode only; absent in packages written before they were exported. */
  twoFactorRecoveryCodes: z.unknown().nullable().optional(),
  preferences: z.unknown().nullable(),
  createdAt: z.string(),
});

const userRoleSchema = z.object({
  userId: z.string(),
  roleId: z.string(),
  assignedAt: z.string(),
});

const sshKeyExportSchema = z.object({
  teamId: z.string().nullable().optional(),

  id: z.string(),
  name: z.string(),
  fingerprint: z.string(),
  publicKey: z.string(),
  // privateKey: null in standard mode, actual key in full mode
  privateKey: z.string().nullable().optional(),
  passphrase: z.string().nullable().optional(),
  description: z.string().nullable(),
  createdById: z.string().nullable(),
  createdAt: z.string(),
});

export const serverExportSchema = z.object({
  teamId: z.string().nullable().optional(),

  id: z.string(),
  name: z.string(),
  host: z.string(),
  port: z.number(),
  username: z.string(),
  sshKeyId: z.string().nullable(),
  // password: null in standard mode, actual password in full mode
  password: z.string().nullable().optional(),
  description: z.string().nullable(),
  tags: z.array(z.string()),
  policyTags: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(POLICY_TAG_REGEX, "Invalid policy tag format"),
    )
    .max(MAX_SERVER_POLICY_TAGS, "At most 10 policy tags are allowed")
    .optional(),
  enabled: z.boolean(),
  connectionType: z.string(),
  publicUrl: z.string().nullable(),
  fileProxyPort: z.number(),
  osDialect: z.string().nullable(),
  osInfo: z.string().nullable(),
  createdAt: z.string(),
  // Optional: packages exported before these were carried still import (with
  // the column defaults, as they did before).
  operatingSystem: z.enum(["LINUX", "WINDOWS"]).optional(),
  /** AGENT nodes come back without their Agent token: the Agent must be reinstalled. */
  managementMode: z.enum(["DIRECT", "AGENT"]).optional(),
  origin: z.enum(["PLATFORM", "CUSTOMER"]).optional(),
  hostKeySha256: z.string().nullable().optional(),
  rdpDomain: z.string().nullable().optional(),
  // rdpPassword: null in standard mode, actual (encrypted) password in full mode
  rdpPassword: z.string().nullable().optional(),
  rdpIgnoreCertificate: z.boolean().optional(),
  rdpCertificateSha256: z.string().nullable().optional(),
  costAutoSync: z.boolean().optional(),
  costMonthlyAmount: z.string().nullable().optional(),
  costCurrency: z.string().optional(),
  costProvider: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  trafficQuotaBytes: byteCount.optional(),
  trafficQuotaMode: z.string().optional(),
  syncTargetAuth: z.enum(["inherit", "credential", "one-time-key"]).optional(),
});

// Customers and who belongs to them: resources carry their teamId, so a
// package must bring the customers it refers to.
const teamExportSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** Set for a deleted customer, kept so its retained resources still have an owner. */
  deletedAt: z.string().nullable().optional(),
});

const identityTemplateExportSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  permissions: z.array(z.string()),
  isBuiltin: z.boolean(),
});

const teamMemberExportSchema = z.object({
  teamId: z.string(),
  userId: z.string(),
  identityTemplateId: z.string(),
  joinedAt: z.string(),
});

const userServerAccessExportSchema = z.object({
  userId: z.string(),
  serverId: z.string(),
  canRead: z.boolean(),
  canConnect: z.boolean(),
  canManage: z.boolean(),
  canFileRead: z.boolean(),
  canFileWrite: z.boolean(),
  canFileDelete: z.boolean(),
});

export const storageNodeExportSchema = z.object({
  teamId: z.string().nullable().optional(),
  // Absent in packages written before this hint: their nodes are recognised by the layouts those releases shipped.
  generatedCustomerRoot: z.literal(true).optional(),

  id: z.string(),
  name: z.string(),
  driver: z.string(),
  isDefault: z.boolean(),
  basePath: z.string(),
  directAccessMode: z.string(),
  publicBaseUrl: z.string().nullable(),
  directAccessExpiresSeconds: z.number(),
  host: z.string().nullable(),
  port: z.number().nullable(),
  username: z.string().nullable(),
  serverId: z.string().nullable(),
  healthStatus: z.enum(["UNKNOWN", "HEALTHY", "UNHEALTHY"]),
  createdAt: z.string(),
  // Optional for packages exported before these were carried.
  /** SFTP host-key pin. */
  hostKeySha256: z.string().nullable().optional(),
  /** WebDAV endpoint and credentials (encrypted): null in standard mode. */
  webdavConfigEncrypted: z.string().nullable().optional(),
});

const userStorageAccessSchema = z.object({
  id: z.string(),
  userId: z.string(),
  storageNodeId: z.string(),
  pathPrefix: z.string(),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  canDelete: z.boolean(),
  quotaBytes: byteCount,
  maxFileBytes: byteCount,
  createdAt: z.string(),
});

const commandTemplateSchema = z.object({
  teamId: z.string().nullable().optional(),
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  command: z.string(),
  rollbackCommand: z.string().nullable(),
  variables: z.array(z.string()),
  tags: z.array(z.string()),
  isBuiltin: z.boolean(),
  createdById: z.string().nullable(),
  createdAt: z.string(),
});

const quickServiceSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  category: z.string(),
  icon: z.string(),
  description: z.string(),
  image: z.string(),
  port: z.number(),
  path: z.string(),
  internalPort: z.number().nullable(),
  extraPortsJson: z.string(),
  command: z.string().nullable(),
  envJson: z.string().optional(),
  volumesJson: z.string().optional(),
  status: z.string(),
  createdAt: z.string(),
  // Multi-instance target: absent in packages written before it.
  instanceKey: z.string().optional(),
  serverId: z.string().nullable().optional(),
});

export const playbookSchema = z.object({
  teamId: z.string().nullable().optional(),

  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  triggerType: z.string(),
  triggerConfig: z.unknown(),
  steps: z.unknown(),
  chainRetry: z.number(),
  enabled: z.boolean(),
  createdById: z.string().nullable(),
  createdAt: z.string(),
});

export const alertRuleSchema = z.object({
  teamId: z.string().nullable().optional(),
  id: z.string(),
  name: z.string(),
  metric: z.string(),
  operator: z.string(),
  threshold: z.number(),
  durationSeconds: z.number(),
  serverIds: z.array(z.string()),
  excludedServerIds: z.array(z.string()).optional().default([]),
  notifyChannels: z.array(z.string()),
  playbookIds: z.array(z.string()).optional().default([]),
  webhookUrl: z.string().nullable(),
  cooldownMinutes: z.number(),
  silenceWindows: z.array(z.string()),
  escalationMinutes: z.number().nullable().optional().default(null),
  onCallUserIds: z.array(z.string()).optional().default([]),
  enabled: z.boolean(),
  createdAt: z.string(),
});

const settingSchema = z.object({
  key: z.string(),
  // 敏感 key 的值导出时清空
  value: z.string(),
});

export const aiProviderExportSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  // apiKey: null in standard mode, actual key in full mode
  apiKey: z.string().nullable().optional(),
  baseUrl: z.string(),
  defaultModel: z.string(),
  availableModels: z.string(),
  isDefault: z.boolean(),
  enabled: z.boolean(),
  settings: z.unknown(),
  createdBy: z.string(),
  createdAt: z.string(),
});

export const announcementSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  level: z.string(),
  pinned: z.boolean(),
  published: z.boolean(),
  startsAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});

export const snippetSchema = z.object({
  id: z.string(),
  scope: z.enum(["UNSCOPED", "PLATFORM", "CUSTOMER"]).optional(), teamId: z.string().nullable().optional(),
  title: z.string(),
  description: z.string().nullable(),
  language: z.string(),
  osDialect: z.enum(["ANY", "LINUX", "WINDOWS"]).optional(),
  content: z.string(),
  tags: z.array(z.string()),
  isPrivate: z.boolean(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});

const approvalPolicyOverrideExportSchema = z
  .object({
    id: z.string(),
    scopeKey: z.string(),
    teamId: z.string().trim().min(1).nullable(),
    serverTag: z
      .string()
      .trim()
      .toLowerCase()
      .regex(POLICY_TAG_REGEX, "Invalid policy tag format")
      .nullable(),
    commandApprovalPolicy: z.enum(["always", "high_risk", "never"]).nullable(),
    aiCommandApprovalPolicy: z.enum(["always", "high_risk", "never"]).nullable(),
    deployApprovalPolicy: z.enum(["always", "high_risk", "never"]).nullable(),
    aiMaxAutomationMode: z.enum(["plan", "confirm", "auto", "full_auto"]).nullable(),
    aiFullAutoAllowCritical: z.literal(false).nullable(),
    description: z.string().max(200).nullable(),
    enabled: z.boolean(),
    version: z.number().int().min(1).optional().default(1),
    createdById: z.string(),
    updatedById: z.string().nullable().optional().default(null),
    createdAt: z.string(),
  })
  .superRefine(refineApprovalOverride);

// ── 完整导出文件 schema ──────────────────────────────────

export const snapshotSchema = z.object({
  schemaVersion: z.literal(EXPORT_SCHEMA_VERSION),
  exportedAt: z.string(),
  sourceDomain: z.string(),
  exportMode: z.enum(["standard", "full"]).optional(),
  /** team = current tenant only; global = platform admin full dump */
  exportScope: z.enum(["team", "global"]).optional(),
  /** team id when exportScope=team */
  exportTeamId: z.string().nullable().optional(),
  tables: z.object({
    // Added after schemaVersion 1 shipped. Packages are files kept outside the hub: one written before must still import.
    // Those also carry `permissions` and `rolePermissions`, a catalogue nothing reads: ignored like every unknown name.
    teams: z.array(teamExportSchema).optional().default([]),
    identityTemplates: z.array(identityTemplateExportSchema).optional().default([]),
    teamMembers: z.array(teamMemberExportSchema).optional().default([]),
    userServerAccess: z.array(userServerAccessExportSchema).optional().default([]),
    roles: z.array(roleSchema),
    users: z.array(userExportSchema),
    userRoles: z.array(userRoleSchema),
    sshKeys: z.array(sshKeyExportSchema),
    servers: z.array(serverExportSchema),
    storageNodes: z.array(storageNodeExportSchema),
    userStorageAccess: z.array(userStorageAccessSchema),
    commandTemplates: z.array(commandTemplateSchema),
    quickServices: z.array(quickServiceSchema),
    playbooks: z.array(playbookSchema),
    alertRules: z.array(alertRuleSchema),
    settings: z.array(settingSchema),
    approvalPolicyOverrides: z.array(approvalPolicyOverrideExportSchema).optional().default([]),
    aiProviders: z.array(aiProviderExportSchema),
    announcements: z.array(announcementSchema),
    snippets: z.array(snippetSchema),
  }),
});
