import { checkSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { intentPrefix } from "./delivery-intent";
import { getLockKeys, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { recordChannelGrant } from "./channel-grants";
import { alertAccountsWhere } from "./incident-channels";
import { sendRuleTest } from "./rule-test-delivery";
import type { AlertRule, Prisma } from "@prisma/client";
import { apiCopy } from "@/lib/i18n/api-copy";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { assertPlaybookCommandStepsInScope } from "@/lib/playbook/service";
import type { PlaybookStep } from "@/lib/playbook/types";
import { PLAYBOOK_RUN_PERMISSION } from "@/lib/playbook/permissions";
import { isGlobalTeamManager, activeCustomerTeamWhere, seesAllCustomers, serverTeamWhere, teamCreateData, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { createdBeforeCursor } from "@/lib/http/page-cursor";
import { defaultAlertEscalationMinutes } from "./rule-defaults";
import { ruleWatches } from "./rule-targets";
import { SERVICE_DOWN_COOLDOWN_MINUTES, starterRuleId } from "./service-down-rule";
import { isPlatformChannel } from "@/lib/notification/channel-names";
import { configuredPlatformChannels } from "@/lib/notification/platform-channels";
import { t } from "@/lib/i18n/service-translations";
import { customerPermissionHoldersWhere } from "@/lib/auth/permission-holders";

export { summarizeTestDeliveries, type AlertRuleTestDelivery, type AlertRuleTestOutcome } from "./rule-test-delivery";
export { listAlertRuleOptions } from "./rule-options";
export { findExpiredIncidents, removeExpiredIncidents } from "./incident-retention";

async function hasDeniedServerReads(session?: TeamSession | null, db: Prisma.TransactionClient = prisma) {
  if (!session?.currentTeamId || isGlobalTeamManager(session)) return false;
  return Boolean(await db.userServerAccess.findFirst({
    where: { userId: session.userId, canRead: false, server: { teamId: session.currentTeamId } },
    select: { serverId: true },
  }));
}

async function assertServerIdsInTeam(serverIds: string[], session?: TeamSession | null, db: Prisma.TransactionClient = prisma) {
  if (!session) return;
  if (serverIds.length === 0) {
    if (await hasDeniedServerReads(session, db)) {
      throw new ForbiddenError(t("backend.alert.selectReadableServers"));
    }
    return;
  }
  const allowed = await db.server.findMany({
    where: { id: { in: serverIds }, ...serverTeamWhere(session) },
    select: { id: true },
  });
  if (allowed.length !== serverIds.length) {
    throw new ValidationError(t("backend.alert.oneOrMoreServeridsAreOutsideTheCurrent"));
  }
}

async function assertPlaybookIdsInTeam(db: Prisma.TransactionClient, playbookIds: string[], session: TeamSession | null | undefined, teamId: string | null, requiresRun = true) {
  if (playbookIds.length === 0) return;
  const canRun = !session || sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION);
  if (requiresRun && !canRun) throw new ForbiddenError(t("backend.alert.bindingPlaybooksRequiresRun"));
  const allowed = await db.playbook.findMany({
    where: { id: { in: playbookIds }, ...(session ? activeCustomerTeamWhere(session) : {}), ...(teamId ? { teamId } : {}) },
    select: { id: true, steps: true },
  });
  if (allowed.length !== playbookIds.length) {
    throw new ValidationError(t("backend.alert.oneOrMorePlaybookidsAreOutsideTheCurrent"));
  }
  const steps = allowed.flatMap((playbook) => playbook.steps as unknown as PlaybookStep[]);
  if (!canRun && steps.some((step) => step.type === "run_command")) {
    throw new ForbiddenError(t("backend.alert.bindingPlaybooksRequiresRun"));
  }
  await assertPlaybookCommandStepsInScope(steps, session, db);
}

/**
 * Mail, Telegram, WeChat and QQ deliver to the platform's own recipients, never to a customer's. A customer rule on them
 * sent the owner whatever its name said, on demand through the test button, so only a platform administrator may
 * route a rule there.
 */
function mayUsePlatformChannels(session?: TeamSession | null): boolean {
  return !session || isGlobalTeamManager(session);
}

/**
 * `granted`: the channels the rule already has. A customer may keep the routing a platform
 * administrator gave a rule when editing it — the edit used to be refused until they were taken off,
 * and the form took them off — but cannot add one. Kept channels still deliver only while the rule matches
 * the configuration the administrator approved (channel-grants.ts): the form says so.
 */
function assertChannelsAllowed(channels: string[] | undefined, session?: TeamSession | null, granted: readonly string[] = []) {
  if (!channels || mayUsePlatformChannels(session)) return;
  if (channels.some((channel) => isPlatformChannel(channel) && !granted.includes(channel))) {
    throw new ValidationError(t("backend.alert.platformChannelsAdminOnly"));
  }
}

export type CreateAlertRuleInput = {
  name: string;
  metric: string;
  operator: string;
  threshold: number;
  durationSeconds?: number;
  serverIds?: string[];
  /** Left out, whichever servers the rule names. */
  excludedServerIds?: string[];
  notifyChannels?: string[];
  webhookUrl?: string;
  playbookIds?: string[];
  cooldownMinutes?: number;
  silenceWindows?: string[];
  escalationMinutes?: number;
  onCallUserIds?: string[];
  enabled?: boolean;
};

/* ── CRUD ─────────────────────────────────────────────────── */

export function formatAlertRuleCursor(rule: { createdAt: Date | string; id: string }): string {
  const ms = rule.createdAt instanceof Date ? rule.createdAt.getTime() : new Date(rule.createdAt).getTime();
  return `${ms}.${rule.id}`;
}

function parseAlertRuleCursor(after?: string): Prisma.AlertRuleWhereInput | null {
  if (!after) return null;
  return /^\d+\./.test(after) ? createdBeforeCursor(after) : { id: { lt: after } };
}

export async function listAlertRules(session?: TeamSession | null, page?: { after?: string; take: number }) {
  let after = page?.after;
  const visible: AlertRule[] = [];
  const take = Math.min(page?.take ?? 200, 201);
  while (!page || visible.length < page.take) {
    const rows = await prisma.alertRule.findMany({
      where: { ...(session ? activeCustomerTeamWhere(session) : {}), ...parseAlertRuleCursor(after) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take,
    });
    visible.push(...await visibleRuleTargets(rows, session));
    if (rows.length < take) break;
    after = formatAlertRuleCursor(rows[rows.length - 1]!);
  }
  return page ? visible.slice(0, page.take) : visible;
}

async function visibleRuleTargets<R extends Pick<AlertRule, "serverIds" | "teamId" | "enabled">>(rows: R[], session?: TeamSession | null) {
  if (!session || rows.length === 0) return rows;
  const targets = [...new Set(rows.flatMap(row => row.serverIds ?? []))];
  const denied = await hasDeniedServerReads(session);
  if (!targets.length && !denied) return rows;
  const readableRows = await prisma.server.findMany({
    where: { id: { in: targets }, ...serverTeamWhere(session) },
    select: { id: true, teamId: true },
  });
  const owners = new Map(readableRows.map(s => [s.id, s.teamId]));
  // Do not expose rules targeting denied hosts (nor active team-wide rules that cover denied hosts).
  return rows.filter((rule) => {
    if (rule.serverIds.length > 0) {
      return rule.serverIds.every(id => owners.has(id) && (rule.teamId === null || owners.get(id) === rule.teamId));
    }
    return !denied || !rule.enabled;
  });
}

const MAX_ALERT_RULES_PER_SCOPE = 200;

export async function createAlertRule(input: CreateAlertRuleInput, session?: TeamSession | null) {
  const serverIds = input.serverIds ?? [];
  const excludedServerIds = input.excludedServerIds ?? [];
  const playbookIds = [...new Set(input.playbookIds ?? [])];
  if (serverIds.length > 500 || excludedServerIds.length > 500 || playbookIds.length > 32) {
    throw new ValidationError(apiCopy("apiCopy.request.body.too.large.c49c1143"));
  }
  if (playbookIds.length > 0 && session && !sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION)) {
    throw new ForbiddenError(t("backend.alert.bindingPlaybooksRequiresRun"));
  }
  assertChannelsAllowed(input.notifyChannels, session);
  await assertServerIdsInTeam(serverIds, session);
  if (excludedServerIds.length) await assertServerIdsInTeam(excludedServerIds, session);
  const teamId = session ? teamCreateData(session).teamId : null;
  const data = ruleData({ ...input, escalationMinutes: input.escalationMinutes ?? await defaultAlertEscalationMinutes() }, teamId ?? null);
  const grant = teamId && session && input.notifyChannels?.some(isPlatformChannel);
  const assertRuleLimit = async (db: Pick<Prisma.TransactionClient, "alertRule">) => {
    const existingCount = await db.alertRule.count({ where: { teamId: teamId ?? null } });
    if (existingCount >= MAX_ALERT_RULES_PER_SCOPE) {
      throw new ValidationError(t("backend.alert.ruleLimitReached", { max: MAX_ALERT_RULES_PER_SCOPE }));
    }
  };
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "alert-rule-quota", JSON.stringify(teamId ?? null));
    await lockAlertPlaybookBindings(tx, playbookIds);
    await assertOnCallUserIdsInTeam(tx, session, teamId ?? null, input.onCallUserIds);
    await assertPlaybookIdsInTeam(tx, playbookIds, session, teamId ?? null);
    await assertRuleLimit(tx);
    const rule = await tx.alertRule.create({ data });
    if (grant) await recordChannelGrant(tx, rule, session.userId);
    return rule;
  });
}

function ruleData(input: CreateAlertRuleInput & { escalationMinutes: number }, teamId: string | null): Prisma.AlertRuleUncheckedCreateInput {
  return {
    name: input.name,
    metric: input.metric,
    operator: input.operator,
    threshold: input.threshold,
    durationSeconds: input.durationSeconds ?? 0,
    serverIds: input.serverIds ?? [],
    excludedServerIds: input.excludedServerIds ?? [],
    notifyChannels: input.notifyChannels ?? ["in_app"],
    webhookUrl: input.webhookUrl ?? null,
    playbookIds: [...new Set(input.playbookIds ?? [])],
    cooldownMinutes: input.cooldownMinutes ?? 30,
    silenceWindows: input.silenceWindows ?? [],
    escalationMinutes: input.escalationMinutes,
    onCallUserIds: input.onCallUserIds ?? [],
    enabled: input.enabled ?? true,
    teamId,
  };
}

/**
 * Takes the lifecycle locks of the playbooks an alert binds, for rule writes, imports and incident remediation alike,
 * in one global order (lock key, then id) so two transactions with overlapping bindings cannot deadlock. Ids whose
 * keys collide share one lock. Returns every distinct id, in that order.
 */
export async function lockAlertPlaybookBindings(tx: Prisma.TransactionClient, ids: readonly string[]): Promise<string[]> {
  const lockKey = (id: string) => getLockKeys("playbook-lifecycle", id).k2;
  const ordered = [...new Set(ids)].sort((a, b) => lockKey(a) - lockKey(b) || a.localeCompare(b));
  const taken = new Set<number>();
  for (const id of ordered) {
    if (taken.has(lockKey(id))) continue;
    taken.add(lockKey(id));
    await lockForTransaction(tx, "playbook-lifecycle", id);
  }
  return ordered;
}

const targetSelect = {
  teamId: true, updatedAt: true, enabled: true, playbookIds: true, serverIds: true,
  excludedServerIds: true, notifyChannels: true, onCallUserIds: true,
} as const;
type RuleTargets = Pick<AlertRule, keyof typeof targetSelect>;

async function assertRuleChangeInScope(db: Prisma.TransactionClient, current: RuleTargets, input: Partial<CreateAlertRuleInput>, session?: TeamSession | null) {
  // Authorize the rule's existing server coverage before allowing edits, retargeting, or disabling.
  // Exception: preserve narrowing a disabled, unbound rule (serverIds: [], enabled: false) to explicit readable targets.
  const narrowingDisabledUnbound =
    !current.enabled && current.serverIds.length === 0 && Boolean(input.serverIds && input.serverIds.length > 0);
  if (!narrowingDisabledUnbound) {
    await assertServerIdsInTeam(current.serverIds, session, db);
  }
  const disablingOnly = input.enabled === false && Object.keys(input).length === 1;
  if (!disablingOnly) {
    assertChannelsAllowed(input.notifyChannels ?? current.notifyChannels, session, current.notifyChannels);
    const requiresRun = input.playbookIds !== undefined || (input.enabled ?? current.enabled);
    await assertPlaybookIdsInTeam(db, input.playbookIds ?? current.playbookIds, session, current.teamId, requiresRun);
  }
  // All customers is the administrator's view. A customer-owned rule still only watches its own servers.
  const targetScope = session && seesAllCustomers(session) && current.teamId ? { ...session, currentTeamId: current.teamId } : session;
  if (input.serverIds !== undefined) {
    await assertServerIdsInTeam(input.serverIds, targetScope, db);
  }
  // Only what is added: a server left out earlier may have moved to another customer or be gone since.
  const added = input.excludedServerIds?.filter((id) => !current.excludedServerIds.includes(id)) ?? [];
  if (added.length) await assertServerIdsInTeam(added, targetScope, db);
  await assertOnCallUserIdsInTeam(db, session, current.teamId, input.onCallUserIds, current.onCallUserIds);
}

async function updateScopedAlertRule(
  id: string,
  session: TeamSession | null | undefined,
  current: RuleTargets,
  input: Partial<CreateAlertRuleInput>,
  data: Prisma.AlertRuleUpdateManyMutationInput,
) {
  if ((input.serverIds && input.serverIds.length > 500) || (input.excludedServerIds && input.excludedServerIds.length > 500) || (input.playbookIds && input.playbookIds.length > 32)) {
    throw new ValidationError(apiCopy("apiCopy.request.body.too.large.c49c1143"));
  }
  const disablingOnly = input.enabled === false && Object.keys(input).length === 1;
  if (!disablingOnly && session) {
    const effectivePlaybooks = input.playbookIds ?? current.playbookIds;
    const requiresRun = input.playbookIds !== undefined || (input.enabled ?? current.enabled);
    if (effectivePlaybooks.length > 0 && requiresRun && !sessionHasPermission(session, PLAYBOOK_RUN_PERMISSION)) {
      throw new ForbiddenError(t("backend.alert.bindingPlaybooksRequiresRun"));
    }
  }
  const where = { id, ...(session ? activeCustomerTeamWhere(session) : {}) };
  const touchesPlatform = [...current.notifyChannels, ...(input.notifyChannels ?? [])]
    .some(isPlatformChannel);
  const [row] = await prisma.$transaction(async (tx) => {
    await lockAlertPlaybookBindings(tx, [...current.playbookIds, ...(input.playbookIds ?? [])]);
    // Check the bindings under the rule row lock before validating the bound definitions.
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM alert_rules WHERE id = ${id}
      AND "teamId" IS NOT DISTINCT FROM ${current.teamId} AND "updatedAt" = ${current.updatedAt} AND enabled = ${current.enabled}
      AND "serverIds" = ${current.serverIds}::text[] AND "playbookIds" = ${current.playbookIds}::text[]
      AND "onCallUserIds" = ${current.onCallUserIds}::text[] AND "excludedServerIds" = ${current.excludedServerIds}::text[]
      AND "notifyChannels" = ${current.notifyChannels}::text[] FOR UPDATE`;
    if (!locked.length) return [];
    await assertRuleChangeInScope(tx, current, input, session);
    const rows = await tx.alertRule.updateManyAndReturn({ where: { ...where, teamId: current.teamId, updatedAt: current.updatedAt }, data });
    if (touchesPlatform && session && rows[0] && (isGlobalTeamManager(session) || !rows[0].notifyChannels.some(isPlatformChannel))) {
      await recordChannelGrant(tx, rows[0], session.userId);
    }
    return rows;
  });
  if (row) return row;
  if (await prisma.alertRule.findFirst({ where, select: { id: true } })) {
    throw new ConflictError(t("backend.alert.ruleChanged"));
  }
  throw new NotFoundError(t("backend.alert.ruleNotFound"));
}

/** The lock must check the exact snapshot from which we derived the replacement list. */
export async function excludeAlertServer(rule: AlertRule, serverId: string, session: TeamSession) {
  const paused = rule.serverIds.length === 1 && rule.serverIds[0] === serverId;
  if (!ruleWatches(rule, serverId) || (paused && !rule.enabled)) {
    if (!(await visibleRuleTargets([rule], session)).length) throw new NotFoundError(t("backend.alert.ruleNotFound"));
    await assertServerIdsInTeam([serverId], session);
    return { rule, paused: false };
  }
  // Removing the last named server would make the rule watch every server.
  const change = paused ? { enabled: false }
    : rule.serverIds.length ? { serverIds: rule.serverIds.filter(id => id !== serverId) }
    : { excludedServerIds: [...rule.excludedServerIds, serverId] };
  const changed = await updateScopedAlertRule(rule.id, session, rule, change, change);
  return { rule: changed, paused };
}

type AlertCondition = Pick<AlertRule, "metric" | "operator" | "threshold">;

export function alertConditionChanged(previous: AlertCondition, change: Partial<AlertCondition>) {
  return (change.metric ?? previous.metric) !== previous.metric
    || (change.operator ?? previous.operator) !== previous.operator
    || (change.threshold ?? previous.threshold) !== previous.threshold;
}

/** What an edit may write; the rest of a rule (its customer, its match state) is the platform's own. */
const EDITABLE_FIELDS = ["name", "metric", "operator", "threshold", "durationSeconds", "serverIds", "excludedServerIds", "notifyChannels", "webhookUrl", "playbookIds",
  "cooldownMinutes", "silenceWindows", "escalationMinutes", "onCallUserIds", "enabled"] as const satisfies ReadonlyArray<keyof CreateAlertRuleInput>;

export async function updateAlertRule(
  id: string,
  input: Partial<CreateAlertRuleInput> & { enabled?: boolean },
  session?: TeamSession | null,
) {
  if (input.playbookIds) input = { ...input, playbookIds: [...new Set(input.playbookIds)] };
  const select = { ...targetSelect, metric: true, operator: true, threshold: true, webhookUrl: true } as const;
  let existing: Pick<AlertRule, keyof typeof select> | null = null;
  if (session) {
    existing = await prisma.alertRule.findFirst({ where: { id, ...activeCustomerTeamWhere(session) }, select });
    if (!existing) throw new NotFoundError(t("backend.alert.ruleNotFound"));
    // Against what the rule already has: a customer keeps an administrator's grant, never adds one.
    assertChannelsAllowed(input.notifyChannels, session, existing.notifyChannels);
  } else if (input.playbookIds !== undefined || input.enabled === true || input.threshold !== undefined || input.operator !== undefined || input.metric !== undefined || input.notifyChannels !== undefined || input.webhookUrl !== undefined) {
    existing = await prisma.alertRule.findUnique({ where: { id }, select });
  }
  // The webhook channel needs an address: the one in this change, or the one the rule already holds (which
  // the edit form cannot send back — the page is never given it).
  if (input.notifyChannels?.includes("webhook") && !(input.webhookUrl ?? existing?.webhookUrl)) {
    throw new ValidationError(t("backend.alert.webhookUrlRequired"));
  }
  const data: Record<string, unknown> = Object.fromEntries(EDITABLE_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]));
  if (existing && alertConditionChanged(existing, input)) data.matchState = {};
  if (existing && (session || input.playbookIds !== undefined || (input.enabled && existing.playbookIds.length))) return updateScopedAlertRule(id, session, existing, input, data);
  return prisma.alertRule.update({ where: { id }, data });
}

export async function deleteAlertRule(id: string, session?: TeamSession | null) {
  const scope = session ? activeCustomerTeamWhere(session) : {};
  return prisma.$transaction(async (tx) => {
    const row = await tx.alertRule.findFirst({ where: { id, ...scope }, select: { id: true, teamId: true, serverIds: true, enabled: true } });
    if (!row) throw new NotFoundError(t("backend.alert.ruleNotFound"));
    if (session) {
      await assertServerIdsInTeam(row.serverIds, session, tx);
    }
    const deleted = await tx.alertRule.deleteMany({
      where: { id, ...scope, teamId: row.teamId, enabled: row.enabled, serverIds: { equals: row.serverIds } },
    });
    if (!deleted.count) throw new NotFoundError(t("backend.alert.ruleNotFound"));
    await tx.setting.deleteMany({ where: { key: { startsWith: intentPrefix(id) } } });
    return { id: row.id, teamId: row.teamId };
  });
}

export async function toggleAlertRule(id: string, session?: TeamSession | null) {
  const current = session
    ? await prisma.alertRule.findFirst({ where: { id, ...activeCustomerTeamWhere(session) }, select: targetSelect })
    : await prisma.alertRule.findUnique({ where: { id }, select: targetSelect });
  if (!current) throw new NotFoundError(t("backend.alert.ruleNotFound"));
  const change = { enabled: !current.enabled };
  if (session || (change.enabled && current.playbookIds.length)) {
    return updateScopedAlertRule(id, session, current, change, change);
  }
  return prisma.alertRule.update({ where: { id }, data: change });
}

export async function testAlertRule(id: string, session?: TeamSession | null) {
  const rule = session
    ? await prisma.alertRule.findFirst({ where: { id, ...activeCustomerTeamWhere(session) } })
    : await prisma.alertRule.findUnique({ where: { id } });
  if (!rule || !(await visibleRuleTargets([rule], session)).length) throw new NotFoundError(t("backend.alert.ruleNotFound"));
  return sendRuleTest(rule, mayUsePlatformChannels(session));
}

/**
 * Seed an empty customer once automatically, or again on explicit request.
 * Starter rules use in-app notifications and the outside channels that are set up.
 */
export async function ensureDefaultAlertRules(session?: TeamSession | null, claim?: SamplingClaim, mode: "automatic" | "manual" = "automatic") {
  const teamId = session?.currentTeamId ?? null;
  const markerKey = teamId ? `${DEFAULT_RULES_MARKER}:${teamId}` : DEFAULT_RULES_MARKER;
  if (session && !teamId && !isGlobalTeamManager(session)) return { created: 0, skipped: true as const };
  if (mode === "automatic" && (await prisma.setting.findUnique({ where: { key: markerKey } }))?.value === "true") return { created: 0, skipped: true as const };
  if (await hasDeniedServerReads(session)) return { created: 0, skipped: true as const };
  if (mode === "automatic" && teamId && await platformRulesTellTheSamePeople(teamId)) return { created: 0, skipped: true as const };
  const notifyChannels = await resolveDefaultNotifyChannels(session);

  // Name, metric, condition, duration (s), cooldown and escalation (min). A watched service says nothing until a
  // service is marked on the services page.
  const defaults: Array<CreateAlertRuleInput & { escalationMinutes: number }> = ([
    ["backend.alert.starter.offline", "server_offline", "eq", 1, 60, 15, 30],
    ["backend.alert.starter.serviceDown", "service_down", "gte", 1, 0, SERVICE_DOWN_COOLDOWN_MINUTES, 30],
    ["backend.alert.starter.cpu", "cpu_usage", "gte", 90, 120, 30, 45],
    ["backend.alert.starter.memory", "mem_usage", "gte", 90, 120, 30, 45],
    ["backend.alert.starter.disk", "disk_usage", "gte", 90, 300, 60, 60],
  ] as const).map(([name, metric, operator, threshold, durationSeconds, cooldownMinutes, escalationMinutes]) => ({
    name: t(name), metric, operator, threshold, durationSeconds, notifyChannels, cooldownMinutes, escalationMinutes,
  }));

  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "default-alert-rules", markerKey);
    await lockForTransaction(tx, "alert-rule-quota", JSON.stringify(teamId));
    await checkSamplingClaim(tx, claim);
    if (mode === "automatic" && (await tx.setting.findUnique({ where: { key: markerKey } }))?.value === "true") return { created: 0, skipped: true as const };
    const created = [];
    if (!await tx.alertRule.count({ where: session ? activeCustomerTeamWhere(session) : {} })) {
      for (const input of defaults) {
        const id = starterRuleId(teamId, input.metric);
        const rule = await tx.alertRule.create({ data: { id, ...ruleData(input, teamId) } });
        if (teamId && session && notifyChannels.some(isPlatformChannel)) {
          await recordChannelGrant(tx, rule, session.userId);
        }
        created.push(rule);
      }
    }
    await tx.setting.upsert({ where: { key: markerKey }, create: { key: markerKey, value: "true" }, update: { value: "true" } });
    return created.length ? { created: created.length, skipped: false as const, rules: created } : { created: 0, skipped: true as const };
  });
}

const DEFAULT_RULES_MARKER = "alerts.defaultRulesSeeded";

/**
 * The notices of a customer without a notification manager of its own go to the platform's administrators, whom the
 * platform's rules tell already: starter rules beside those reported everything to them twice.
 */
async function platformRulesTellTheSamePeople(teamId: string): Promise<boolean> {
  const [platformRules, managers] = await Promise.all([
    prisma.alertRule.count({ where: { teamId: null, enabled: true } }),
    prisma.user.count({ where: { status: { not: "DISABLED" }, ...customerPermissionHoldersWhere("notification:manage", teamId) } }),
  ]);
  return platformRules > 0 && managers === 0;
}

/** The platform's rules that watch the servers of the customer a platform administrator has selected; its own list leaves them out. */
export async function listPlatformRulesBehind(session: TeamSession): Promise<AlertRule[]> {
  return isGlobalTeamManager(session) && session.currentTeamId ? prisma.alertRule.findMany({ where: { teamId: null, enabled: true } }) : [];
}

async function assertOnCallUserIdsInTeam(
  db: Prisma.TransactionClient, session: TeamSession | null | undefined, teamId: string | null,
  userIds: string[] = [], existing: string[] = [],
) {
  if (!session || !userIds.length) return;
  // A customer may keep a platform administrator already on call, but cannot appoint one.
  const added = [...new Set(userIds)].filter(id => !existing.includes(id));
  if (!added.length) return;
  const admin = isGlobalTeamManager(session);
  if (!admin && !teamId) {
    throw new ValidationError(apiCopy("apiCopy.oncalluserids.require.a.team.context.895b2a56"));
  }
  const allowed = admin ? alertAccountsWhere(teamId) : { teamMembership: { is: { teamId: teamId! } } };
  if (await db.user.count({ where: { id: { in: added }, ...allowed } }) !== added.length) {
    throw new ValidationError(admin ? apiCopy("apiCopy.alertRule.invalidOnCall") : apiCopy("apiCopy.oncalluserids.must.be.members.of.the.current.team.28c63b6c"));
  }
}

async function resolveDefaultNotifyChannels(session?: TeamSession | null): Promise<string[]> {
  // A customer's starter rules stay off the platform's own mailbox and bots.
  if (!mayUsePlatformChannels(session)) return ["in_app"];
  // Settings that cannot be read leave the in-app notice.
  return ["in_app", ...await configuredPlatformChannels().catch(() => [])];
}
