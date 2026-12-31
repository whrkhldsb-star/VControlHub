import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { alertThresholdCrossed } from "@/lib/alert/operator";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { jobVisibilityWhere } from "@/lib/job/visibility";

const triggerSchema = z.object({
  type: z.enum(["alert_rule", "capacity_forecast"]),
  serverId: z.string().min(1),
  alertRuleId: z.string().min(1),
  incidentId: z.string().min(1),
  metric: z.string().min(1),
  operator: z.enum(["gt", "gte", "lt", "lte", "eq"]),
  threshold: z.number(),
  value: z.number(),
  triggeredAt: z.iso.datetime(),
});

type Trigger = z.infer<typeof triggerSchema>;

function canTrace(session: TeamSession) {
  return sessionHasPermission(session, "playbook:read") && sessionHasPermission(session, "notification:manage")
    && sessionHasPermission(session, "server:read") && sessionHasPermission(session, "task:read");
}

/** The incident page has already scoped these openings. Link only to journals the same reader can open. */
export async function remediationJobs(incidents: Array<{ id: string; createdAt: Date }>, session: TeamSession) {
  const links = new Map<string, Array<{ jobId: string; name: string; status: string }>>();
  if (!incidents.length || !canTrace(session)) return links;
  const openings = new Map(incidents.map(row => [`alert:${row.id}:${row.createdAt.toISOString()}`, row.id]));
  const runs = await prisma.playbookRun.findMany({
    where: {
      ...activeCustomerTeamWhere(session), dryRun: false, jobId: { not: null }, triggerKey: { in: [...openings.keys()] },
      playbook: activeCustomerTeamWhere(session),
    },
    select: { triggerKey: true, jobId: true, status: true, playbook: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const ids = runs.flatMap(run => run.jobId ? [run.jobId] : []);
  if (!ids.length) return links;
  const jobs = await prisma.job.findMany({
    where: { id: { in: ids }, type: "playbook.run", ...jobVisibilityWhere(session) },
    select: { id: true },
  });
  const visible = new Set(jobs.map(job => job.id));
  for (const run of runs) {
    const id = run.triggerKey && openings.get(run.triggerKey);
    if (!id || !run.jobId || !visible.has(run.jobId)) continue;
    const rows = links.get(id) ?? [];
    rows.push({ jobId: run.jobId, name: run.playbook.name, status: run.status });
    links.set(id, rows);
  }
  return links;
}

/** Use the first sample after the run. A much later healthy reading cannot validate an old intervention. */
async function followUp(tx: Prisma.TransactionClient, trigger: Trigger, teamId: string | null, completedAt: Date | null) {
  if (!completedAt) return null;
  const afterRun = { gt: completedAt, lte: new Date() };
  const sample = await tx.metricSnapshot.findFirst({
    where: { serverId: trigger.serverId, teamId, createdAt: afterRun, observedAt: afterRun },
    select: { observedAt: true, intervalSeconds: true, isOnline: true, cpuUsage: true, memUsage: true, diskUsage: true, load1: true },
    orderBy: [{ observedAt: "asc" }, { id: "asc" }],
  });
  if (!sample?.observedAt || sample.observedAt.getTime() - completedAt.getTime() > 2 * sample.intervalSeconds * 1000) return null;
  const readings: Record<string, number | null> = {
    cpu_usage: sample.cpuUsage, mem_usage: sample.memUsage, disk_usage: sample.diskUsage, load_avg: sample.load1,
  };
  const value = trigger.metric === "server_offline" ? Number(!sample.isOnline)
    : sample.isOnline ? readings[trigger.metric] : null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return {
    at: sample.observedAt.toISOString(), value,
    stillTriggered: alertThresholdCrossed(trigger.operator, value, trigger.threshold),
  };
}

// The step result only remembers the latest attempt. Each dispatch has a durable key for this run.
async function commandReceipts(tx: Prisma.TransactionClient, session: TeamSession, runId: string, teamId: string | null) {
  if (!sessionHasPermission(session, "command:read")) return [];
  const commands = await tx.commandRequest.findMany({
    where: {
      idempotencyKey: { startsWith: `playbook:${runId}:step:` }, teamId, origin: "PLAYBOOK",
      targets: { some: { server: { AND: [{ teamId }, serverTeamWhere(session)] } } },
    },
    select: {
      id: true, status: true, createdAt: true, decisionSource: true,
      approvals: {
        orderBy: { createdAt: "desc" }, take: 1,
        select: { approved: true, createdAt: true, approver: { select: { username: true, displayName: true } } },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return commands.map(({ id, status, createdAt, decisionSource, approvals: [review] }) => ({
    id, status, decisionSource, at: createdAt.toISOString(),
    review: review ? {
      at: review.createdAt.toISOString(), approved: review.approved,
      by: review.approver.displayName || review.approver.username,
    } : null,
  }));
}

/** Called after job visibility has been checked. Never expose a newer opening of the same incident. */
export async function remediationEvidence(jobId: string, session: TeamSession) {
  if (!canTrace(session)) return null;
  return prisma.$transaction(async tx => {
    const run = await tx.playbookRun.findFirst({
      where: { jobId, dryRun: false, ...activeCustomerTeamWhere(session) },
      select: {
        id: true, playbookId: true, status: true, teamId: true, triggerKey: true, triggerContext: true,
        startedAt: true, completedAt: true,
      },
    });
    if (!run) return null;
    const parsed = triggerSchema.safeParse(run.triggerContext);
    if (!parsed.success) return null;
    const trigger = parsed.data;
    if (run.triggerKey !== `alert:${trigger.incidentId}:${trigger.triggeredAt}`) return null;
    const server = await tx.server.findFirst({
      where: { id: trigger.serverId, ...serverTeamWhere(session) }, select: { name: true, teamId: true },
    });
    if (!server || (run.teamId !== null && server.teamId !== run.teamId)) return null;
    const incident = await tx.alertIncident.findFirst({
      where: {
        id: trigger.incidentId, serverId: trigger.serverId, ruleId: trigger.alertRuleId, createdAt: new Date(trigger.triggeredAt),
        rule: { OR: [{ teamId: null }, { teamId: server.teamId }] },
      },
      select: { status: true, resolvedAt: true, rule: { select: { name: true } } },
    });
    if (!incident) return null;
    return {
      trigger, serverName: server.name, ruleName: incident.rule.name, incidentStatus: incident.status,
      resolvedAt: incident.resolvedAt?.toISOString() ?? null, playbookId: run.playbookId, runId: run.id,
      status: run.status, startedAt: run.startedAt?.toISOString() ?? null, completedAt: run.completedAt?.toISOString() ?? null,
      commands: await commandReceipts(tx, session, run.id, run.teamId),
      verification: await followUp(tx, trigger, server.teamId, run.completedAt),
    };
  }, { isolationLevel: "RepeatableRead" });
}

export type RemediationEvidence = NonNullable<Awaited<ReturnType<typeof remediationEvidence>>>;
