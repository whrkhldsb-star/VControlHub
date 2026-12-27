import { requireSession } from "@/lib/auth/require-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getAllSettingsMasked, getSettingUpdateMetadata } from "@/lib/settings/service";
import { VALID_SETTING_KEYS } from "@/lib/settings/schema";
import { getRuntimeSettingSummaries } from "@/lib/settings/runtime";
import { getAvailableDefaultPageOptions } from "@/lib/settings/user-preferences";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { listAllServerPickerOptions } from "@/lib/server/option-pages";

import { UnifiedSettingsPageClient } from "./unified-settings-page-client";
import { runningBuildLabel } from "@/lib/runtime/build-info";
import { PageShell } from "@/components/page-shell";

export const dynamic = "force-dynamic";

// Every key the settings page can save: a fixed list here fell behind as
// sections were added, and their "last changed" showed no record.
const SETTINGS_AUDIT_KEYS = VALID_SETTING_KEYS;

export default async function SettingsPage() {
  const session = await requireSession("/settings");
  const canManage = sessionHasPermission(session, "user:manage");
  // Config import, cross-team export and secret-bearing export are reserved for
  // the built-in admin role — `user:manage` can also arrive as a direct grant,
  // and the API refuses those callers (see lib/system/platform-admin.ts).
  const isPlatformAdmin = isGlobalTeamManager(session);
  // Layered approval overrides are platform-wide: global team managers only (the API enforces the same).
  const canManagePolicyOverrides = canManage
    && isPlatformAdmin
    && sessionHasPermission(session, "team:manage");
  const defaultPageOptions = getAvailableDefaultPageOptions((permission) =>
    sessionHasPermission(session, permission),
  );

  const [settings, runtimeSettings, settingUpdateMetadata, policyPreviewServers] = canManage
    ? await Promise.all([
      // Masked read: sensitive values (smtp.pass, telegram.botToken, …)
      // must not ship to the browser in the SSR payload. The save path
      // keeps a secret sent back as the "***" sentinel (see /api/settings PATCH).
      getAllSettingsMasked(),
      getRuntimeSettingSummaries(),
      getSettingUpdateMetadata(SETTINGS_AUDIT_KEYS),
      // The approval-policy preview picks servers by name, customer and tag, not by typed ids.
      canManagePolicyOverrides ? listAllServerPickerOptions() : Promise.resolve(undefined),
    ])
    : [{}, [], {}, undefined];
  // Show each runtime knob's effective value: without a database row that is
  // the environment variable (or the built-in default), not the default alone.
  const effectiveSettings: Record<string, string> = { ...settings };
  for (const summary of runtimeSettings) {
    if (summary.source !== "database") effectiveSettings[summary.key] = String(summary.value);
  }
  return (
    <PageShell>
      <UnifiedSettingsPageClient
        settings={effectiveSettings}
        runtimeSettings={runtimeSettings}
        settingUpdateMetadata={settingUpdateMetadata}
        canManage={canManage}
        isPlatformAdmin={isPlatformAdmin}
        buildLabel={isPlatformAdmin ? await runningBuildLabel() : null}
        canManagePolicyOverrides={canManagePolicyOverrides}
        policyPreviewServers={policyPreviewServers}
        defaultPageOptions={defaultPageOptions}
      />
    </PageShell>
  );
}
