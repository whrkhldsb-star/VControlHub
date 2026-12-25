import { AI_OPS_BINDING_KEY, prepareAiOpsProviderBinding } from "@/lib/ai/ops/provider-binding";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { OFFSITE_SETTING_KEYS, parseConfigFromMap } from "@/lib/settings/offsite-schema";
import { apiCopy, currentCopyLocale } from "@/lib/i18n/api-copy";
import { z } from "zod";
import {
  getAllSettingsMasked,
  getSetting,
  isValidSettingKey,
  normalizeStoredSetting,
  setManySettings,
} from "@/lib/settings/service";
import { MASKED_VALUE, isSensitiveKey } from "@/lib/settings/field-predicates";
import { isApprovalPolicySettingKey } from "@/lib/settings/command-policy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
// The request-aware translator: translations#t answers in Chinese whenever it
// is given vars or no locale, so an English settings page got Chinese errors.
import { t } from "@/lib/i18n/service-translations";
import { ValidationError } from "@/lib/errors";
import { localizeSchemaMessage } from "@/lib/i18n/schema-copy";
import { turnstileProbeNeeded, verifyTurnstileProbe } from "@/lib/auth/turnstile";
import { TURNSTILE_SECRET_KEY_SETTING, TURNSTILE_SITE_KEY_SETTING } from "@/lib/settings/turnstile-preflight";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/**
 * `turnstileProbeToken`: the widget token the settings page got from the Turnstile site key being saved. A new
 * or changed pair of keys is stored only once it verifies with the secret being saved (verifyTurnstileProbe).
 */
const patchBodySchema = z.object({
  reauthorizeProvider: z.boolean().optional(),
  turnstileProbeToken: z.string().max(4096).optional(),
}).catchall(z.string());

/** Whoever changes these has to hold `ai:ops:manage` too. */
const AI_OPS_KEYS = new Set(["ai.ops.mode", "ai.ops.provider", "ai.maxAutomationMode", "ai.maxFullAutoTtlMinutes", "ai.fullAutoAllowCritical"]);

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "user:manage", errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async () => {
    // getAllSettingsMasked already masks sensitive values (***)
    const settings = await getAllSettingsMasked();
    delete settings[AI_OPS_BINDING_KEY];
    return jsonResponse({ settings });
  });
}

export async function PATCH(request: Request) {
  return withApiRoute(request, { permission: "user:manage", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 400, errorMessage: apiCopy("apiCopy.failed.to.save.2c079972"), bodySchema: patchBodySchema }, async ({ session, body }) => {
    const { reauthorizeProvider, turnstileProbeToken, ...settings } = body;
    const entries: Array<{ key: string; value: string }> = [];
    const rejectedKeys: string[] = [];
    const validationErrors: string[] = [];
    for (const [key, sent] of Object.entries(settings)) {
      if (key === AI_OPS_BINDING_KEY || !isValidSettingKey(key)) {
        rejectedKeys.push(key);
        continue;
      }
      // A secret sent back as the masked sentinel keeps its stored value.
      // Only secrets are masked, so "***" is a real value for any other key.
      if (sent === MASKED_VALUE && isSensitiveKey(key)) continue;
      if (AI_OPS_KEYS.has(key)) {
        assertAiOpsPlatformReader(session);
        if (!sessionHasPermission(session, "ai:ops:manage")) {
          rejectedKeys.push(key);
          continue;
        }
      }
      let value: string;
      try {
        value = normalizeStoredSetting(key, sent);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        validationErrors.push(error.message);
        continue;
      }
      if (key !== "ai.ops.provider") entries.push({ key, value });
      else if (await getSetting(key) !== value || (value && reauthorizeProvider === true)) entries.push(...await prepareAiOpsProviderBinding(value, session.userId));
    }

    // offsite.* used to be stored unchecked; one bad endpoint or provider
    // then failed every offsite path with a ConfigError and no field named.
    const offsiteEntries = entries.filter((entry) => entry.key.startsWith("offsite."));
    if (offsiteEntries.length > 0) {
      try {
        const config = parseConfigFromMap(Object.fromEntries(offsiteEntries.map((entry) => [entry.key, entry.value])));
        for (const entry of offsiteEntries) {
          if (OFFSITE_SETTING_KEYS.some((key) => key === entry.key)) {
            entry.value = String(config[entry.key.slice(8) as keyof typeof config]);
          }
        }
      } catch (error) {
        validationErrors.push(
          error instanceof z.ZodError
            ? error.issues.map((issue) => `offsite.${issue.path.join(".")}: ${localizeSchemaMessage(issue.message, currentCopyLocale() ?? "en")}`).join("; ")
            : error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (rejectedKeys.length > 0 || validationErrors.length > 0) {
      return jsonResponse(
        {
          error: [
            rejectedKeys.length > 0 ? t("backend.settings.rejectedKeys", { keys: rejectedKeys.join(", ") }) : null,
            ...validationErrors,
          ].filter(Boolean).join("; "),
          rejectedKeys,
          details: validationErrors,
        },
        { status: 400 }
      );
    }

    if (entries.length === 0) {
      return jsonResponse({
        success: true,
        message: t("backend.settings.noValidUpdates"),
      });
    }

    // Turning Cloudflare Turnstile on (or changing its keys) with a pair that does not belong together refuses
    // every login, the administrator's too: the page proves the pair with a live widget first.
    const turnstileWrites = new Map(entries
      .filter((entry) => entry.key === TURNSTILE_SITE_KEY_SETTING || entry.key === TURNSTILE_SECRET_KEY_SETTING)
      .map((entry) => [entry.key, entry.value]));
    if (turnstileWrites.size > 0) {
      const [siteKey, secretKey] = await Promise.all([
        getSetting(TURNSTILE_SITE_KEY_SETTING).catch(() => ""),
        getSetting(TURNSTILE_SECRET_KEY_SETTING).catch(() => ""),
      ]);
      const next = {
        siteKey: turnstileWrites.get(TURNSTILE_SITE_KEY_SETTING) ?? siteKey,
        secretKey: turnstileWrites.get(TURNSTILE_SECRET_KEY_SETTING) ?? secretKey,
      };
      if (turnstileProbeNeeded({ siteKey, secretKey }, next)) {
        const verdict = await verifyTurnstileProbe(next, turnstileProbeToken);
        if (!verdict.ok) {
          return jsonResponse({
            error: verdict.reason === "missing"
              ? t("backend.settings.turnstileProbeRequired")
              : verdict.reason === "unreachable"
                ? t("backend.settings.turnstileProbeUnreachable")
                : t("backend.settings.turnstileProbeRejected", { codes: verdict.codes || "rejected" }),
            turnstileProbe: verdict.reason,
          }, { status: 400 });
        }
      }
    }

    const auditedChanges: Record<string, { before: string; after: string }> = {};
    for (const entry of entries) {
      if (isApprovalPolicySettingKey(entry.key) || entry.key === "ai.maxFullAutoTtlMinutes" || entry.key === "navigation.hiddenPages") {
        const before = await getSetting(entry.key).catch(() => "");
        if (before !== entry.value) {
          auditedChanges[entry.key] = { before, after: entry.value };
        }
      }
    }

    await setManySettings(entries, session.userId);
    await auditUserAction(session.userId, "settings.update", {
      keys: entries.map((entry) => entry.key),
      count: entries.length,
      ...(Object.keys(auditedChanges).length > 0 ? { changes: auditedChanges } : {}),
    }, undefined, null);
    return jsonResponse({ success: true });
  });
}
