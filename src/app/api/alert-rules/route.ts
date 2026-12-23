import { containsNul } from "@/lib/text/strip-nul";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  formatAlertRuleCursor,
  listAlertRules,
  createAlertRule,
  updateAlertRule,
  deleteAlertRule,
  testAlertRule,
  toggleAlertRule,
  ensureDefaultAlertRules,
} from "@/lib/alert/service";
import { auditUserAction } from "@/lib/auth/audit-log";
import { PLAYBOOK_COMMAND_PERMISSION, PLAYBOOK_RUN_PERMISSION } from "@/lib/playbook/permissions";
import { toAlertRuleDto } from "@/lib/alert/rule-dto";
import { ALERT_CHANNELS } from "@/lib/notification/channel-names";
import { evaluateAlerts } from "@/lib/health/service";
import { withApiRoute, type ApiRouteOptions } from "@/lib/auth/api-guard";
import { requestLocale } from "@/lib/settings/request-locale";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { validateWebhookUrlSyntax } from "@/lib/security/webhook-url";

import { ValidationError } from "@/lib/errors";
import { teamWhere } from "@/lib/auth/team-scope";
import { rejectOversizedFormBody } from "@/lib/http/form-body-limit";
import { MAX_NON_FILE_FORM_BYTES } from "@/lib/http/request-body";
import { withPlatformCopyLocale } from "@/lib/settings/background-locale";
import { t } from "@/lib/i18n/service-translations";
import { jsonResponse } from "@/lib/http/json-response";
import { leaveServerOut } from "@/lib/alert/leave-server-out";
import { auditTargetNames } from "@/lib/audit/command-record";
export const dynamic = "force-dynamic";

const metrics = [
  "cpu_usage",
  "mem_usage",
  "disk_usage",
  "server_offline",
  "network_in",
  "network_out",
  "load_avg",
  "swap_usage",
  // How many watched services of a server are not running (the services page marks them).
  "service_down",
  // Capacity-forecast metrics (days until projected 85%) — UI + capacity-alert-link
  "capacity_cpu_days",
  "capacity_mem_days",
  "capacity_disk_days",
] as const;
const operators = ["gt", "gte", "lt", "lte", "eq"] as const;
const silenceWindowSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, "Silence period format should be HH:mm-HH:mm, e.g. 22:00-08:00");

/** The rule's fields as a request may name them, without creation defaults. */
const alertRuleFields = {
  name: z.string().trim().min(1, "Rule name is required").max(100, "Rule name is too long"),
  metric: z.enum(metrics),
  operator: z.enum(operators),
  threshold: z.coerce.number().finite().min(0).max(100000),
  durationSeconds: z.coerce.number().int().min(0).max(86_400).optional(),
  serverIds: z.array(z.string().trim().min(1).max(128)).max(500).transform((v) => [...new Set(v)]),
  excludedServerIds: z.array(z.string().trim().min(1).max(128)).max(500).transform((v) => [...new Set(v)]),
  notifyChannels: z.array(z.enum(ALERT_CHANNELS)).max(8).transform((v) => [...new Set(v)]),
  playbookIds: z.array(z.string().trim().min(1).max(128)).max(32).transform((v) => [...new Set(v)]),
  webhookUrl: z.preprocess(
    (value) => {
      if (typeof value !== "string" || !value.trim()) return undefined;
      const result = validateWebhookUrlSyntax(value.trim());
      return result.ok ? result.url : value;
    },
    z
      .string()
      .trim()
      .url()
      .startsWith("https://", "Webhook URL must use https://")
      .refine(
        (value) => validateWebhookUrlSyntax(value).ok,
        "Webhook URL is not allowed to point to localhost or internal network address",
      )
      .optional(),
  ),
  cooldownMinutes: z.coerce.number().int().min(1).max(10_080).optional(),
  silenceWindows: z.array(silenceWindowSchema).max(8),
  escalationMinutes: z.coerce.number().int().min(1).max(10_080).optional(),
  onCallUserIds: z.array(z.string().trim().min(1)).max(50),
  enabled: z.boolean().optional(),
};

const alertRuleSchemaBase = z.object({
  ...alertRuleFields,
  serverIds: alertRuleFields.serverIds.default([]),
  excludedServerIds: alertRuleFields.excludedServerIds.default([]),
  notifyChannels: alertRuleFields.notifyChannels.default(["in_app"]),
  playbookIds: alertRuleFields.playbookIds.default([]),
  silenceWindows: alertRuleFields.silenceWindows.default([]),
  onCallUserIds: alertRuleFields.onCallUserIds.default([]),
});

function requireWebhookUrlWhenEnabled(
  value: { notifyChannels?: readonly string[]; webhookUrl?: string },
  ctx: z.RefinementCtx,
) {
  if (value.notifyChannels?.includes("webhook") && !value.webhookUrl) {
    ctx.addIssue({
      code: "custom",
      path: ["webhookUrl"],
      message: "Webhook URL is required when Webhook is enabled",
    });
  }
}

/** Offline rules compare value 1/0 (eq/1). Coerce leftover UI defaults (gte/85). */
function normalizeOfflineAlertRuleFields<
  T extends { metric?: string; operator?: string; threshold?: number },
>(value: T): T {
  if (value.metric === "server_offline") {
    return { ...value, operator: "eq", threshold: 1 };
  }
  return value;
}

const alertRuleSchema = alertRuleSchemaBase
  .superRefine(requireWebhookUrlWhenEnabled)
  .transform(normalizeOfflineAlertRuleFields);

// Built from the fields, not from the creation schema: zod 4 fills .default()
// values in for absent keys even under .partial(), so an update that named
// only a threshold reset the rule to every server, in-app delivery only, and
// no playbooks, silence windows or on-call users.
// The webhook address is not required here, unlike on creation: the stored one is never sent to the page, so
// an edit names the channel without it, and only the rule knows whether an address is there
// (updateAlertRule checks). Required here, a rule with a webhook could not be edited without retyping it.
// Every way a change is named, in one object: the older toggle, a test send, the starter rules, or an edit.
const patchAlertRuleSchema = z.object(alertRuleFields)
  .partial()
  .extend({
    id: z.string().trim().min(1).optional(),
    toggleId: z.string().trim().min(1).optional(),
    testId: z.string().trim().min(1).optional(),
    ensureDefaults: z.literal(true).optional(),
    /** With `id`: this one server is no longer watched by the rule (an incident's menu). */
    leaveOutServerId: z.string().trim().min(1).max(128).optional(),
  })
  .transform(normalizeOfflineAlertRuleFields);

/**
 * A change is one intent: turn the rule over (the older toggle), send a test, add the starter rules, take one server
 * out of the rule, or edit the rule (turning it on or off is an edit of enabled). A body that names the rule twice
 * with the same id still means that rule. Any other mix let the first matching branch swallow the rest and is refused.
 */
function patchIntent(body: z.infer<typeof patchAlertRuleSchema>) {
  const { id, toggleId, testId, ensureDefaults, leaveOutServerId, ...changes } = body;
  const rules = new Set([id, toggleId, testId].filter(Boolean));
  const edits = Object.values(changes).some((value) => value !== undefined);
  const other = toggleId || testId || ensureDefaults;
  if (rules.size > 1 || (toggleId && testId) || ((other || leaveOutServerId) && edits) || (ensureDefaults && rules.size > 0) || (leaveOutServerId && other)) {
    throw new ValidationError(t("backend.request.oneChangeAtATime"));
  }
  if (ensureDefaults) return { kind: "ensureDefaults" } as const;
  if (toggleId) return { kind: "toggle", id: toggleId } as const;
  if (testId) return { kind: "test", id: testId } as const;
  if (!id) throw new ValidationError(apiCopy("apiCopy.missing.rule.id.be309df5"));
  if (leaveOutServerId) return { kind: "leaveOut", id, serverId: leaveOutServerId } as const;
  return { kind: "update", id, changes } as const;
}

function wantsHtml(request: Request) {
  return request.headers.get("accept")?.includes("text/html") ?? false;
}

async function parseBody(request: Request) {
  const form = await request.formData();
  for (const [key, value] of form.entries()) {
    if (containsNul(key) || (typeof value === "string" && containsNul(value))) {
      throw new ValidationError(t("backend.http.requestContainsNul"), { field: "body" });
    }
  }
  return {
    name: String(form.get("name") ?? ""),
    metric: String(form.get("metric") ?? ""),
    operator: String(form.get("operator") ?? ""),
    threshold: String(form.get("threshold") ?? ""),
    durationSeconds: form.get("durationSeconds")
      ? String(form.get("durationSeconds"))
      : undefined,
    serverIds: form.getAll("serverIds").map(String).filter(Boolean),
    excludedServerIds: form.getAll("excludedServerIds").map(String).filter(Boolean),
    notifyChannels: form.getAll("notifyChannels").map(String).filter(Boolean),
    playbookIds: form.getAll("playbookIds").map(String).filter(Boolean),
    webhookUrl: form.get("webhookUrl")
      ? String(form.get("webhookUrl"))
      : null,
    cooldownMinutes: form.get("cooldownMinutes")
      ? String(form.get("cooldownMinutes"))
      : undefined,
    silenceWindows: form.getAll("silenceWindows").map(String).map((value) => value.trim()).filter(Boolean),
    escalationMinutes: form.get("escalationMinutes")
      ? String(form.get("escalationMinutes"))
      : undefined,
    onCallUserIds: form.getAll("onCallUserIds").map(String).filter(Boolean),
  };
}

function auditRuleDetail(rule: {
  id?: string;
  name?: string;
  metric?: string;
  notifyChannels?: string[];
  playbookIds?: string[];
  webhookUrl?: string | null;
}) {
  return {
    ruleId: rule.id ?? null,
    name: rule.name ?? null,
    metric: rule.metric ?? null,
    notifyChannels: rule.notifyChannels ?? [],
    playbookIds: rule.playbookIds ?? [],
    webhookConfigured: Boolean(rule.webhookUrl),
  };
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "notification:manage" },
    async ({ session }) => {
      // Fresh installs previously left alert evaluation as a pure no-op.
      // Bootstrap a small starter pack the first time the page/API is loaded.
      await ensureDefaultAlertRules(session);
      const { after } = parseSearchParams(request, z.object({ after: z.string().min(1).max(200).optional() }));
      const rows = await listAlertRules(session, { after, take: 201 });
      const rules = rows.slice(0, 200);
      return jsonResponse({ rules: rules.map(toAlertRuleDto), nextCursor: rows.length > 200 ? formatAlertRuleCursor(rules.at(-1)!) : null });
    },
  );
}

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  const isFormSubmission =
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data");
  // Form posts are parsed manually below, so the shared bodySchema byte cap
  // cannot apply — reject oversized / length-undeclared bodies up front
  // (a chunked post would otherwise buffer unbounded bytes in formData()).
  const rejected = isFormSubmission
    ? rejectOversizedFormBody(request, MAX_NON_FILE_FORM_BYTES, {
        tooLargeMessage: t("backend.request.bodyTooLarge", await requestLocale(request)),
      })
    : null;
  if (rejected) return rejected;
  const options = {
    permission: "notification:manage",
    optionalTokenPermissions: [PLAYBOOK_RUN_PERMISSION, PLAYBOOK_COMMAND_PERMISSION],
    rateLimit: GENERAL_WRITE_LIMIT,
    errorStatus: 400,
    errorMessage: apiCopy("apiCopy.failed.to.create.99af0e81"),
    ...(isFormSubmission ? {} : { bodySchema: alertRuleSchema }),
  } satisfies ApiRouteOptions;
  return withApiRoute(
    request,
    options,
    async ({ session, body }) => {
      const input = isFormSubmission
        ? alertRuleSchema.parse(await parseBody(request))
        : body;
      const rule = await createAlertRule(input, session);
      await auditUserAction(
        session.userId,
        "alert_rule.create",
        auditRuleDetail(rule), undefined, rule.teamId);
      if (wantsHtml(request)) {
        return NextResponse.redirect(new URL("/alert-rules", request.url), {
          status: 303,
        });
      }
      return jsonResponse({ rule: toAlertRuleDto(rule) }, { status: 201 });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "notification:manage",
      optionalTokenPermissions: [PLAYBOOK_RUN_PERMISSION, PLAYBOOK_COMMAND_PERMISSION],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.update.8eb4917b"),
      bodySchema: patchAlertRuleSchema,
    },
    async ({ session, body }) => {
      const intent = patchIntent(body);
      if (intent.kind === "toggle") {
        const result = await toggleAlertRule(intent.id, session);
        await auditUserAction(session.userId, "alert_rule.toggle", {
          ruleId: intent.id,
          enabled: Boolean(result.enabled),
        }, undefined, result.teamId);
        return jsonResponse({ rule: toAlertRuleDto(result) });
      }
      if (intent.kind === "test") {
        const result = await testAlertRule(intent.id, session);
        await auditUserAction(session.userId, "alert_rule.test", {
          ruleId: result.rule.id,
          name: result.rule.name,
          channels: result.deliveries.map((delivery) => delivery.channel),
          statuses: result.deliveries.map((delivery) => delivery.status),
          outcome: result.outcome,
        }, undefined, result.rule.teamId);
        const { teamId: _teamId, ...rule } = result.rule;
        return jsonResponse({ ...result, rule });
      }
      if (intent.kind === "ensureDefaults") {
        const result = await ensureDefaultAlertRules(session, undefined, "manual");
        await auditUserAction(session.userId, "alert_rule.ensure_defaults", {
          created: result.created,
          skipped: result.skipped,
        }, undefined, session.currentTeamId);
        const rules = await listAlertRules(session);
        return jsonResponse({ ...result, rules: rules.map(toAlertRuleDto) });
      }
      if (intent.kind === "leaveOut") {
        const { rule, paused } = await leaveServerOut(intent.id, intent.serverId, session);
        const [serverName] = await auditTargetNames([intent.serverId]);
        await auditUserAction(session.userId, "alert_rule.update", { ...auditRuleDetail(rule), leftOutServer: serverName ?? intent.serverId }, undefined, rule.teamId);
        return jsonResponse({ rule: toAlertRuleDto(rule), paused });
      }
      const { id, changes } = intent;
      const result = await updateAlertRule(id, changes, session);
      await auditUserAction(
        session.userId,
        "alert_rule.update",
        // Turning a rule on or off is an edit now: the audit still says which way it went.
        { ...auditRuleDetail(result), ...(changes.enabled !== undefined && { enabled: Boolean(result.enabled) }) }, undefined, result.teamId);
      return jsonResponse({ rule: toAlertRuleDto(result) });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    { permission: "notification:manage", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => {
      // No catch-and-flatten here: deleteAlertRule throws NotFoundError (404)
      // for missing/cross-team rules and Prisma errors (500) otherwise —
      // wrapping either in ValidationError turned both into a 400 and told the
      // client a valid request was malformed. apiCatch maps AppError statuses.
      const { id: alertRuleId } = parseSearchParams(request, idQuerySchema);
      if (!alertRuleId)
        throw new ValidationError(apiCopy("apiCopy.missing.rule.id.be309df5"));
      const deleted = await deleteAlertRule(alertRuleId, session);
      await auditUserAction(session.userId, "alert_rule.delete", { ruleId: alertRuleId }, undefined, deleted.teamId);
      return jsonResponse({ success: true });
    },
  );
}

export async function PUT(request: Request) {
  return withApiRoute(
    request,
    { permission: "notification:manage", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => {
      // Same contract as DELETE: worker/DB failures are 5xx, not validation
      // errors — see the DELETE note.
      // Scope the manual "evaluate now" to the caller's team. Left unscoped,
      // any notification:manage operator could drive every tenant's alert
      // lifecycle — opening/escalating incidents, paging their on-call, and
      // running their playbooks. teamWhere({}) for a global manager keeps the
      // fleet-wide behaviour; the background worker still calls it with no arg.
      // Worded for the people it notifies, not for whoever started it.
      await withPlatformCopyLocale(() => evaluateAlerts({ ruleWhere: teamWhere(session), session }));
      await auditUserAction(session.userId, "alert_rule.evaluate", {
        manual: true,
      }, undefined, session.currentTeamId);
      return jsonResponse({ success: true });
    },
  );
}
