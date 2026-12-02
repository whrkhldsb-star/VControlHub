/**
 * Serverless hosted-AI query handlers (no SSH / no bound serverId).
 *
 * Schedule mutations are handled by the approval transaction in hosted-service.
 */

import { Prisma, type CommandTemplate } from "@prisma/client";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import type { KnowledgeBudget } from "./knowledge";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, rawTeamScope, seesAllCustomers, serverTeamWhere } from "@/lib/auth/team-scope";
import { redactTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { projectScheduledTask } from "@/lib/scheduled-task/visibility";

export type SafeActionResult = { success: boolean; data: unknown; error?: string };

type TeamScope = (Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>) | null;

/** Customer-scoped records need a session to scope them; nothing is listed without one. */
function scopeRequired(locale: Locale) {
  return { success: false as const, data: null, error: t("backend.team.activeTeamRequired", locale) };
}

function periodToSince(periodRaw: unknown): { since: Date; period: string } {
  const period = typeof periodRaw === "string" ? periodRaw.trim().toLowerCase() : "today";
  const now = Date.now();
  if (period === "7d" || period === "7days" || period === "week") {
    return { since: new Date(now - 7 * 24 * 3600_000), period: "7d" };
  }
  if (period === "30d" || period === "30days" || period === "month") {
    return { since: new Date(now - 30 * 24 * 3600_000), period: "30d" };
  }
  // today (default): last 24h of samples
  return { since: new Date(now - 24 * 3600_000), period: "today" };
}

/**
 * Handle a serverless query action. Returns null when the actionType is not
 * one of the serverless queries (caller falls through to SSH execution).
 */
export async function executeServerlessQuery(
  action: { actionType: string; params: Record<string, unknown> },
  scope: TeamScope,
  locale: Locale = "zh",
  budget?: KnowledgeBudget,
): Promise<SafeActionResult | null> {
  if (action.actionType === "search_knowledge") {
    const query = typeof action.params.query === "string" ? action.params.query : "";
    const knowledgeBaseId =
      typeof action.params.knowledgeBaseId === "string" ? action.params.knowledgeBaseId : undefined;
    const limitRaw = action.params.limit;
    const limit =
      typeof limitRaw === "number"
        ? limitRaw
        : typeof limitRaw === "string"
          ? Number(limitRaw)
          : 5;
    const { searchKnowledge } = await import("./knowledge");
    const hits = await searchKnowledge({
      query,
      budget,
      knowledgeBaseId,
      limit: Number.isFinite(limit) ? Math.max(1, Math.min(8, Math.trunc(limit))) : 5,
      // Always pass a session when available so teamWhere applies; never force currentTeamId=null.
      session: scope ?? undefined,
    });
    return {
      success: true,
      data: {
        hits: hits.map((h) => ({
          // Recorded so a replay of this result can re-check that the viewer may still read the knowledge base.
          knowledgeBaseId: h.knowledgeBaseId,
          knowledgeBase: h.knowledgeBaseName,
          document: h.documentTitle,
          chunkIndex: h.chunkIndex,
          score: h.score,
          excerpt: Array.from(h.content).slice(0, 1200).join(""),
        })),
        count: hits.length,
      },
    };
  }

  if (action.actionType === "list_servers") {
    const servers = await prisma.server.findMany({
      where: scope ? serverTeamWhere(scope) : { teamId: null },
      orderBy: [{ enabled: "desc" }, { name: "asc" }],
      // The OS and management mode tell the model which tools a server supports (Windows: Agent-only).
      select: { id: true, name: true, host: true, port: true, username: true, enabled: true, operatingSystem: true, managementMode: true },
      take: 500, // P2: server 总数有限
    });
    return { success: true, data: { servers } };
  }

  if (action.actionType === "list_backups") {
    const typeFilter =
      typeof action.params.type === "string" && action.params.type.trim()
        ? action.params.type.trim().toUpperCase()
        : undefined;
    const statusFilter =
      typeof action.params.status === "string" && action.params.status.trim()
        ? action.params.status.trim().toUpperCase()
        : undefined;
    const records = await prisma.backupRecord.findMany({
      where: {
        ...(scope ? activeCustomerTeamWhere(scope) : { teamId: null }),
        ...(typeFilter ? { type: typeFilter } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        type: true,
        status: true,
        note: true,
        fileSize: true,
        createdAt: true,
        completedAt: true,
        errorMessage: true,
      },
    });
    return {
      success: true,
      data: {
        backups: records.map((r) => ({
          id: r.id,
          type: r.type,
          status: r.status,
          note: r.note,
          fileSize: r.fileSize ?? null,
          createdAt: r.createdAt.toISOString(),
          completedAt: r.completedAt?.toISOString() ?? null,
          errorMessage: r.errorMessage,
        })),
        count: records.length,
      },
    };
  }

  if (action.actionType === "query_traffic") {
    if (!scope) return scopeRequired(locale);
    const { since, period } = periodToSince(action.params.period);
    const serverPredicate = { server: serverTeamWhere(scope) };
    const where = {
      sampledAt: { gte: since },
      ...(seesAllCustomers(scope)
        ? { OR: [{ serverId: null }, serverPredicate] }
        : serverPredicate),
    };
    // The whole period, computed by the database. The average used to be taken over the newest 2,000 samples:
    // on a fleet that writes that many in an hour or two, "7d" and "30d" answered with the last hour's average.
    const [groups, latest] = await Promise.all([
      prisma.trafficSnapshot.groupBy({ by: ["serverId"], where, _sum: { rxRateBps: true, txRateBps: true }, _count: { _all: true } }),
      prisma.trafficSnapshot.findFirst({
        where,
        orderBy: { sampledAt: "desc" },
        select: { source: true, serverId: true, iface: true, rxRateBps: true, txRateBps: true, sampledAt: true },
      }),
    ]);
    // Take provenance from the very rows that produced the sums. A separate inventory or DISTINCT
    // lookup could miss a contributor if samples or grants changed between the queries.
    const sampleCount = groups.reduce((sum, group) => sum + group._count._all, 0);
    return {
      success: true,
      data: {
        period,
        sampleCount,
        contributingServerIds: groups.flatMap(group => group.serverId ? [group.serverId] : []),
        averageRxBps: sampleCount ? Math.round(groups.reduce((sum, group) => sum + (group._sum.rxRateBps ?? 0), 0) / sampleCount) : 0,
        averageTxBps: sampleCount ? Math.round(groups.reduce((sum, group) => sum + (group._sum.txRateBps ?? 0), 0) / sampleCount) : 0,
        latest: latest
          ? {
              source: latest.source,
              serverId: latest.serverId,
              iface: latest.iface,
              rxRateBps: latest.rxRateBps,
              txRateBps: latest.txRateBps,
              sampledAt: latest.sampledAt.toISOString(),
            }
          : null,
        note: sampleCount === 0
          ? t("backend.ai.noTrafficSamplesInPeriod", locale)
          : undefined,
      },
    };
  }

  if (action.actionType === "list_scheduled_tasks") {
    if (!scope) return scopeRequired(locale);
    const { listScheduledTasks } = await import("@/lib/scheduled-task/service");
    const tasks = await listScheduledTasks(50, scope);
    return {
      success: true,
      data: {
        // The schedule page's projection: another creator's last result (command output) is blanked for a
        // viewer who may not read that task's body. The creator is recorded so a replay re-projects it.
        tasks: tasks.map((task) => projectScheduledTask(task, scope)).map((task) => ({
          id: task.id,
          name: task.name,
          cronExpression: task.cronExpression,
      ...(task.scheduleType ? { scheduleType: task.scheduleType } : {}),
      ...(task.runAt ? { runAt: task.runAt.toISOString() } : {}),
      ...(typeof task.approvalRequired === "boolean" ? { approvalRequired: task.approvalRequired } : {}),
      ...(task.source ? { source: task.source } : {}),
          status: task.status,
          nextRunAt: task.nextRunAt?.toISOString?.() ?? task.nextRunAt ?? null,
          lastRunAt: task.lastRunAt?.toISOString?.() ?? task.lastRunAt ?? null,
          lastResult:
            typeof task.lastResult === "string"
              ? task.lastResult.slice(0, 200)
              : task.lastResult,
          createdById: task.createdById ?? null,
        })),
        count: tasks.length,
      },
    };
  }

  if (action.actionType === "list_command_templates") {
    if (!scope) return scopeRequired(locale);
    const { seedBuiltinTemplates } = await import("@/lib/command-template/service");
    await seedBuiltinTemplates();
    const query = typeof action.params.query === "string" ? action.params.query.trim() : "";
    const pattern = `%${escapeLikeLiteral(query)}%`;
    const tenant = rawTeamScope(scope, Prisma.sql`c."teamId"`);
    const match = query ? Prisma.sql`AND (c.name ILIKE ${pattern} OR c.description ILIKE ${pattern}
      OR EXISTS (SELECT 1 FROM unnest(c.tags) AS tag WHERE tag ILIKE ${pattern}))` : Prisma.empty;
    const filtered = await prisma.$queryRaw<CommandTemplate[]>`
      SELECT c.* FROM command_templates c LEFT JOIN teams owner ON owner.id = c."teamId"
      WHERE (c."isBuiltin" OR (owner.id IS NOT NULL AND owner."deletedAt" IS NULL AND ${tenant})) ${match}
      ORDER BY c."isBuiltin" DESC, c.name, c.id LIMIT 100`;
    return {
      success: true,
      data: {
        // Another author's command and rollback bodies are read only by their author or a command approver, as
        // on the templates page. The author is recorded so a replay re-projects the body for the viewer then.
        templates: filtered.map((template) => redactTemplateBody(template, scope)).map((template) => ({
          id: template.id,
          name: template.name,
          description: template.description,
          command: template.command,
          rollbackCommand: template.rollbackCommand,
          variables: template.variables,
          tags: template.tags,
          isBuiltin: template.isBuiltin,
          createdById: template.createdById ?? null,
        })),
        count: filtered.length,
      },
    };
  }

  if (action.actionType === "manage_cron") {
    return { success: false, data: null, error: t("backend.ai.actionIsNotPendingConfirmation", locale) };
  }

  return null;
}
