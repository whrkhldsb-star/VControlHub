import { checkSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { intentPrefix } from "./delivery-intent";
import { getLockKeys, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { recordChannelGrant } from "./channel-grants";
import { alertRuleLines } from "./metric-unit";
import type { AlertRule, Prisma } from "@prisma/client";
import { apiCopy } from "@/lib/i18n/api-copy";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { assertPlaybookCommandStepsInScope } from "@/lib/playbook/service";
import type { PlaybookStep } from "@/lib/playbook/types";
import { PLAYBOOK_RUN_PERMISSION } from "@/lib/playbook/permissions";
import { isGlobalTeamManager, activeCustomerTeamWhere, serverTeamWhere, teamCreateData, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { defaultAlertEscalationMinutes } from "./rule-defaults";
import { SERVICE_DOWN_COOLDOWN_MINUTES, starterRuleId } from "./service-down-rule";
import { isPlatformChannel, PLATFORM_CHANNELS } from "@/lib/notification/channel-names";
import { configuredPlatformChannels, sendToPlatformChannel } from "@/lib/notification/platform-channels";
import { createNotification } from "@/lib/notification/service";
import { fetchWebhookSafely } from "@/lib/security/webhook-url";
import { t } from "@/lib/i18n/service-translations";
import { customerPermissionHoldersWhere, permissionHoldersWhere } from "@/lib/auth/permission-holders";

/* ── Types ────────────────────────────────────────────────── */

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
  const dot = after.indexOf(".");
  if (dot > 0) {
    const ms = Number(after.slice(0, dot));
    const id = after.slice(dot + 1);
    if (Number.isFinite(ms) && id) {
      const createdAt = new Date(ms);
      return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
    }
  }
  return { id: { lt: after } };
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
  await assertOnCallUserIdsInTeam(input.onCallUserIds ?? [], session);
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

type RuleTargets = Pick<AlertRule, "teamId" | "updatedAt" | "enabled" | "playbookIds" | "serverIds" | "excludedServerIds" | "notifyChannels">;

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
  if (input.serverIds !== undefined) {
    await assertServerIdsInTeam(input.serverIds, session, db);
  }
  // Only what is added: a server left out earlier may have moved to another customer or be gone since.
  const added = input.excludedServerIds?.filter((id) => !current.excludedServerIds.includes(id)) ?? [];
  if (added.length) await assertServerIdsInTeam(added, session, db);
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
  const select = { teamId: true, updatedAt: true, metric: true, operator: true, threshold: true, webhookUrl: true, enabled: true, playbookIds: true, serverIds: true, excludedServerIds: true, notifyChannels: true } as const;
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
  if (input.onCallUserIds !== undefined) await assertOnCallUserIdsInTeam(input.onCallUserIds, session);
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
  const select = { teamId: true, updatedAt: true, enabled: true, playbookIds: true, serverIds: true, excludedServerIds: true, notifyChannels: true } as const;
  const current = session
    ? await prisma.alertRule.findFirst({ where: { id, ...activeCustomerTeamWhere(session) }, select })
    : await prisma.alertRule.findUnique({ where: { id }, select });
  if (!current) throw new NotFoundError(t("backend.alert.ruleNotFound"));
  const change = { enabled: !current.enabled };
  if (session || (change.enabled && current.playbookIds.length)) {
    return updateScopedAlertRule(id, session, current, change, change);
  }
  return prisma.alertRule.update({ where: { id }, data: change });
}

export type AlertRuleTestDelivery = {
  channel: string;
  status: "sent" | "skipped" | "failed";
  message: string;
};

/**
 * What a test send amounted to: delivered everywhere, partly, nowhere because every channel failed, or
 * nowhere because every channel was skipped. Answered with the deliveries, so no caller has to work it out
 * and none can call "nothing was delivered" a success.
 */
export type AlertRuleTestOutcome = "sent" | "partial" | "failed" | "skipped";

export function summarizeTestDeliveries(deliveries: ReadonlyArray<Pick<AlertRuleTestDelivery, "status">>): AlertRuleTestOutcome {
  const sent = deliveries.some((delivery) => delivery.status === "sent");
  const failed = deliveries.some((delivery) => delivery.status === "failed");
  if (sent) return failed ? "partial" : "sent";
  return failed ? "failed" : "skipped";
}

export async function testAlertRule(id: string, session?: TeamSession | null): Promise<{ rule: { id: string; teamId: string | null; name: string; metric: string; notifyChannels: string[]; webhookConfigured: boolean }; deliveries: AlertRuleTestDelivery[]; outcome: AlertRuleTestOutcome }> {
  const rule = session
    ? await prisma.alertRule.findFirst({ where: { id, ...activeCustomerTeamWhere(session) } })
    : await prisma.alertRule.findUnique({ where: { id } });
  if (!rule || !(await visibleRuleTargets([rule], session)).length) throw new NotFoundError(t("backend.alert.ruleNotFound"));

  const deliveries: AlertRuleTestDelivery[] = [];
  const title = t("backend.alert.testTitle", { name: rule.name });
  const message = t("backend.alert.testMessage", { name: rule.name });

  if (rule.notifyChannels.includes("in_app")) {
    const admins = await prisma.user.findMany({
      where: { status: { not: "DISABLED" }, ...permissionHoldersWhere("notification:manage", rule.teamId) },
      select: { id: true },
      take: 100,
    });
    const results = await Promise.allSettled(admins.map((admin) => createNotification({
      userId: admin.id,
      type: "server_alert",
      notice: { code: "alertTest", params: { rule: rule.name } },
      title,
      message,
      actionUrl: "/alert-rules",
      teamId: rule.teamId ?? null,
    })));
    const failed = results.filter((result) => result.status === "rejected").length;
    deliveries.push(admins.length === 0
      // Nobody to tell is not a delivery: "sent to 0 administrators" read as a success.
      ? { channel: "in_app", status: "skipped", message: t("backend.alert.testInAppNoRecipients") }
      : {
        channel: "in_app",
        status: failed === 0 ? "sent" : "failed",
        message:
          failed === 0
            ? t("backend.alert.testInAppSent", { count: admins.length })
            : t("backend.alert.testInAppPartialFail", { failed, total: admins.length }),
      });
  }

  if (rule.notifyChannels.includes("webhook")) {
    if (!rule.webhookUrl) {
      deliveries.push({ channel: "webhook", status: "skipped", message: t("backend.alert.testWebhookSkipped") });
    } else {
      try {
        const delivery = await fetchWebhookSafely(rule.webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            test: true,
            alert: rule.name,
            metric: rule.metric,
            threshold: rule.threshold,
            timestamp: new Date().toISOString(),
          }),
        });
        if (!delivery.ok) {
          throw new Error(delivery.error);
        }
        if (!delivery.response.ok) {
          throw new Error(`HTTP ${delivery.response.status}`);
        }
        deliveries.push({ channel: "webhook", status: "sent", message: t("backend.alert.testWebhookSent") });
      } catch (error) {
        deliveries.push({ channel: "webhook", status: "failed", message: error instanceof Error ? error.message : t("backend.alert.testWebhookFailed") });
      }
    }
  }

  const contextLines = alertRuleLines(rule, t);

  // A customer's test never reaches the platform's own mailbox or bot (see PLATFORM_CHANNELS); rules saved
  // before that rule may still list them.
  const platformChannelsAllowed = mayUsePlatformChannels(session);
  for (const channel of PLATFORM_CHANNELS) {
    if (!rule.notifyChannels.includes(channel)) continue;
    if (!platformChannelsAllowed) {
      deliveries.push({ channel, status: "skipped", message: t("backend.alert.platformChannelsAdminOnly") });
      continue;
    }
    try {
      const { accepted, rejected } = await sendToPlatformChannel(channel, { title, message, contextLines, path: "/alert-rules" });
      const total = accepted.length + rejected.length;
      deliveries.push(rejected.length === 0
        ? { channel, status: "sent", message: t("backend.alert.testSent", { count: total }) }
        : { channel, status: "failed", message: accepted.length === 0 ? rejected[0]!.reason : t("backend.alert.testPartialFail", { failed: rejected.length, total }) });
    } catch (error) {
      deliveries.push({ channel, status: "failed", message: error instanceof Error ? error.message : t("backend.alert.testFailed") });
    }
  }

  if (deliveries.length === 0) {
    deliveries.push({ channel: "none", status: "skipped", message: t("backend.alert.testNoChannel") });
  }

  return {
    rule: {
      id: rule.id,
      teamId: rule.teamId,
      name: rule.name,
      metric: rule.metric,
      notifyChannels: rule.notifyChannels,
      webhookConfigured: Boolean(rule.webhookUrl),
    },
    deliveries,
    outcome: summarizeTestDeliveries(deliveries),
  };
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

async function assertOnCallUserIdsInTeam(userIds: string[], session?: TeamSession | null) {
  if (!session || userIds.length === 0) return;
  if (sessionHasPermission(session, "team:manage")) return;
  const teamId = session.currentTeamId;
  if (!teamId) {
    throw new ValidationError(apiCopy("apiCopy.oncalluserids.require.a.team.context.895b2a56"));
  }
  const members = await prisma.teamMember.findMany({
    where: { teamId, userId: { in: userIds } },
    select: { userId: true },
  });
  if (members.length !== new Set(userIds).size) {
    throw new ValidationError(apiCopy("apiCopy.oncalluserids.must.be.members.of.the.current.team.28c63b6c"));
  }
}


async function resolveDefaultNotifyChannels(session?: TeamSession | null): Promise<string[]> {
  // A customer's starter rules stay off the platform's own mailbox and bots.
  if (!mayUsePlatformChannels(session)) return ["in_app"];
  // Settings that cannot be read leave the in-app notice.
  return ["in_app", ...await configuredPlatformChannels().catch(() => [])];
}
