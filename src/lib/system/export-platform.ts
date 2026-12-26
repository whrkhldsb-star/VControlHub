import { prisma } from "@/lib/db";
import { dateToISO, exportSecret } from "./export-serialization";
import type { ExportMode, ExportScope } from "./export-types";
import { isPortableSettingKey, PORTABLE_SETTING_KEYS } from "@/lib/settings/portable-keys";
import { readStoredSetting } from "@/lib/settings/schema";
import { isSensitiveSettingKey } from "./config-schema";
import { readAllPages, readSettingPages, type ExportDb } from "./export-pages";

export async function exportSettings(mode: ExportMode, scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  return readSettingPages(
    // Only the public registry is portable: process state in the same table never leaves the installation.
    async (page) => db.setting.findMany({
      where: { key: { in: [...PORTABLE_SETTING_KEYS] } },
      orderBy: { key: "asc" },
      ...page,
    }),
    (page) => page
      .filter((r) => isPortableSettingKey(r.key))
      .map((r) => ({
        key: r.key,
        value: isSensitiveSettingKey(r.key) ? exportSecret(mode, r.value, "") : readStoredSetting(r.key, r.value),
      })),
  );
}

export async function exportAiProviders(mode: ExportMode, scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  return readAllPages(
    async (page) => db.aiProvider.findMany({
      orderBy: [{ name: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        type: true,
        baseUrl: true,
        defaultModel: true,
        availableModels: true,
        isDefault: true,
        enabled: true,
        settings: true,
        createdBy: true,
        createdAt: true,
        apiKey: mode === "full",
      },
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      apiKey: exportSecret(mode, r.apiKey, null),
      baseUrl: r.baseUrl,
      defaultModel: r.defaultModel,
      availableModels: r.availableModels,
      isDefault: r.isDefault,
      enabled: r.enabled,
      settings: r.settings,
      createdBy: r.createdBy,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}

export async function exportAnnouncements(scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  return readAllPages(
    async (page) => db.announcement.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      level: r.level,
      pinned: r.pinned,
      published: r.published,
      startsAt: dateToISO(r.startsAt),
      expiresAt: dateToISO(r.expiresAt),
      createdBy: r.createdBy,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}

export async function exportApprovalPolicyOverrides(scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  return readAllPages(
    async (page) => db.approvalPolicyOverride.findMany({
      orderBy: [{ scopeKey: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      scopeKey: r.scopeKey,
      teamId: r.teamId,
      serverTag: r.serverTag,
      commandApprovalPolicy: r.commandApprovalPolicy as "always" | "high_risk" | "never" | null,
      aiCommandApprovalPolicy: r.aiCommandApprovalPolicy as "always" | "high_risk" | "never" | null,
      deployApprovalPolicy: r.deployApprovalPolicy as "always" | "high_risk" | "never" | null,
      aiMaxAutomationMode: r.aiMaxAutomationMode as "plan" | "confirm" | "auto" | "full_auto" | null,
      aiFullAutoAllowCritical: r.aiFullAutoAllowCritical === false ? false as const : null,
      description: r.description,
      enabled: r.enabled,
      version: r.version,
      createdById: r.createdById,
      updatedById: r.updatedById,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}
