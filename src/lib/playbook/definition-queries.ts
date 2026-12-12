import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, liveCustomerRowsWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { PLAYBOOK_APPROVAL_PERMISSION, PLAYBOOK_COMMAND_PERMISSION, PLAYBOOK_RUN_PERMISSION } from "./permissions";
import { isCronTriggerConfig } from "./trigger-utils";
import type { PlaybookRecord, PlaybookStep, TriggerConfig, TriggerType } from "./types";
import { projectWebhookConfig } from "./webhook-result";

type RawPlaybook = {
  id: string;
  name: string;
  description: string | null;
  triggerType: string;
  triggerConfig: unknown;
  steps: unknown;
  chainRetry: number;
  enabled: boolean;
  nextRunAt: Date | null;
  lastTriggeredAt: Date | null;
  metricMatchState: unknown;
  createdById: string | null;
  teamId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export const creatorSelect = {
  status: true, mustChangePassword: true,
  roles: { where: { role: { key: "admin" } }, select: { roleId: true } },
  teamMembership: { select: { teamId: true, team: { select: { deletedAt: true } }, identityTemplate: { select: { permissions: true } } } },
} satisfies Prisma.UserSelect;

type Creator = Prisma.UserGetPayload<{ select: typeof creatorSelect }>;

function ownerIsActive(creator: Creator | null | undefined, teamId: string | null) {
  if (!creator || creator.status === "DISABLED" || creator.mustChangePassword) return false;
  if (creator.roles.length) return true;
  const membership = creator.teamMembership;
  return Boolean(membership && membership.teamId === teamId && !membership.team.deletedAt
    && membership.identityTemplate.permissions.includes(PLAYBOOK_RUN_PERMISSION));
}

export function narrowPlaybook(row: RawPlaybook & { creator?: Creator | null }) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    triggerType: row.triggerType as TriggerType,
    triggerConfig: row.triggerConfig as TriggerConfig,
    steps: row.steps as PlaybookStep[],
    chainRetry: row.chainRetry,
    enabled: row.enabled,
    nextRunAt: row.nextRunAt,
    lastTriggeredAt: row.lastTriggeredAt,
    createdById: row.createdById,
    teamId: row.teamId,
    ownerActive: ownerIsActive(row.creator, row.teamId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function mayReadCommandSteps(session?: TeamSession | null) {
  return Boolean(session && (sessionHasPermission(session, PLAYBOOK_COMMAND_PERMISSION) || sessionHasPermission(session, PLAYBOOK_APPROVAL_PERMISSION)));
}

export function projectPlaybook(playbook: PlaybookRecord, session?: TeamSession | null) {
  const showWebhook = session && sessionHasPermission(session, "playbook:manage");
  const showCommand = mayReadCommandSteps(session);
  return {
    ...playbook,
    // The parked revision is worker state; the editor/API sees the expression and its (possibly absent) next date.
    triggerConfig: playbook.triggerType === "cron" && isCronTriggerConfig(playbook.triggerConfig)
      ? { expression: playbook.triggerConfig.expression } : playbook.triggerConfig,
    steps: (Array.isArray(playbook.steps) ? playbook.steps : []).filter((step) => step?.type).map((step) => {
      if (step.type === "run_command" && !showCommand) {
        return { id: step.id, type: step.type, name: step.name, retry: step.retry, timeoutSec: step.timeoutSec, config: {} };
      }
      if (step.type !== "call_webhook" || showWebhook) return step;
      const config = projectWebhookConfig(step);
      return {
        id: step.id, name: /https?:\/\//i.test(step.name) ? `${config.method} ${config.host}` : step.name,
        type: step.type, retry: step.retry, timeoutSec: step.timeoutSec, config,
      };
    }),
  };
}

export async function listPlaybooks(session?: TeamSession, page?: { after?: string; take: number }) {
  const where = session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere();
  const rows = await prisma.playbook.findMany({
    where: { ...where, ...(page?.after ? { id: { lt: page.after } } : {}) },
    orderBy: page ? { id: "desc" } : [{ createdAt: "desc" }, { id: "desc" }],
    take: page?.take,
    include: { creator: { select: creatorSelect } },
  });
  return rows.map((row) => projectPlaybook(narrowPlaybook(row), session));
}

export async function getPlaybookDefinition(
  id: string,
  session?: TeamSession | null,
) {
  const where = session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere();
  const row = await prisma.playbook.findFirst({ where: { id, ...where }, include: { creator: { select: creatorSelect } } });
  return row ? narrowPlaybook(row) : null;
}

export async function getPlaybook(id: string, session?: TeamSession | null) {
  const playbook = await getPlaybookDefinition(id, session);
  return playbook ? projectPlaybook(playbook, session) : null;
}
