import { prisma } from "@/lib/db";
import { dateToISO, exportSecret } from "./export-serialization";
import type { ExportMode, ExportScope } from "./export-types";
import { readAllPages, teamScopedWhere, type ExportDb } from "./export-pages";
import { redactPlaybookWebhooks } from "./playbook-webhooks";

export async function exportCommandTemplates(scope: ExportScope, teamId: string | null, db: ExportDb = prisma) {
  return readAllPages(
    async (page) => db.commandTemplate.findMany({
      where: scope === "team" && teamId ? teamScopedWhere(teamId) : {},
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      // The local catalog is seeded by name. Its database ids differ by installation.
      id: r.isBuiltin ? `builtin:${r.name}` : r.id,
      name: r.name,
      description: r.description,
      command: r.command,
      rollbackCommand: r.rollbackCommand,
      variables: r.variables,
      tags: r.tags,
      isBuiltin: r.isBuiltin,
      createdById: r.createdById,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}

export async function exportQuickServices(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  // Hub-host services belong to the global package. Team scope includes only
  // remote services whose server belongs to this customer.
  return readAllPages(
    async (page) => db.quickService.findMany({
      ...(scope === "team" && teamId ? { where: { server: { teamId } } } : {}),
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => mapQuickService(r, mode)),
  );
}

function mapQuickService(
  r: {
    id: string;
    slug: string;
    name: string;
    category: string;
    icon: string;
    description: string;
    image: string;
    port: number;
    path: string;
    internalPort: number | null;
    extraPortsJson: string;
    command: string | null;
    envJson: string;
    volumesJson: string;
    status: string;
    createdAt: Date;
    instanceKey?: string;
    serverId?: string | null;
  },
  mode: ExportMode = "standard",
) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    category: r.category,
    icon: r.icon,
    description: r.description,
    image: r.image,
    port: r.port,
    path: r.path,
    internalPort: r.internalPort,
    extraPortsJson: r.extraPortsJson,
    command: r.command,
    // Standard exports must not leak service secrets (API tokens, root passwords, etc.).
    envJson: exportSecret(mode, r.envJson, "{}"),
    volumesJson: exportSecret(mode, r.volumesJson, "[]"),
    status: r.status,
    createdAt: dateToISO(r.createdAt),
    instanceKey: r.instanceKey ?? "hub-host",
    serverId: r.serverId ?? null,
  };
}

export async function exportPlaybooks(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  return readAllPages(
    async (page) => db.playbook.findMany({
      where,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      triggerType: r.triggerType,
      // parkedCronExpression is worker-owned state for a particular revision, not portable configuration.
      triggerConfig: r.triggerType === "cron" && r.triggerConfig && typeof r.triggerConfig === "object" && !Array.isArray(r.triggerConfig)
        ? Object.fromEntries(Object.entries(r.triggerConfig).filter(([key]) => key !== "parkedCronExpression")) : r.triggerConfig,
      steps: mode === "full" ? r.steps : redactPlaybookWebhooks(r.steps),
      chainRetry: r.chainRetry,
      enabled: r.enabled,
      createdById: r.createdById,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}

export async function exportAlertRules(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  return readAllPages(
    async (page) => db.alertRule.findMany({
      where,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      name: r.name,
      metric: r.metric,
      operator: r.operator,
      threshold: r.threshold,
      durationSeconds: r.durationSeconds,
      serverIds: r.serverIds, excludedServerIds: r.excludedServerIds,
      notifyChannels: r.notifyChannels,
      playbookIds: r.playbookIds,
      // A webhook address usually carries its token: like passwords and keys, only the full export holds it.
      webhookUrl: exportSecret(mode, r.webhookUrl, null),
      cooldownMinutes: r.cooldownMinutes,
      silenceWindows: r.silenceWindows,
      escalationMinutes: r.escalationMinutes,
      onCallUserIds: r.onCallUserIds,
      enabled: r.enabled,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt),
    })),
  );
}

export async function exportSnippets(
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  if (scope === "team" && !teamId) return [];
  return readAllPages(
    async (page) => db.snippet.findMany({
      // The customer a snippet was created for owns it, even after its author transfers.
      ...(scope === "team" && teamId ? { where: teamScopedWhere(teamId) } : {}),
      orderBy: [{ title: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map(mapSnippet),
  );
}

function mapSnippet(r: {
  id: string;
  scope: "UNSCOPED" | "PLATFORM" | "CUSTOMER";
  teamId: string | null;
  title: string;
  description: string | null;
  language: string;
  osDialect?: "ANY" | "LINUX" | "WINDOWS";
  content: string;
  tags: string[];
  isPrivate: boolean;
  createdBy: string | null;
  createdAt: Date;
}) {
  return {
    id: r.id,
    scope: r.scope,
    teamId: r.teamId,
    title: r.title,
    description: r.description,
    language: r.language,
    osDialect: r.osDialect ?? ("ANY" as const),
    content: r.content,
    tags: r.tags,
    isPrivate: r.isPrivate,
    createdBy: r.createdBy,
    createdAt: dateToISO(r.createdAt),
  };
}
