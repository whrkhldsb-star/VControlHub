import type { DashboardWidgetId } from "@/lib/settings/user-preferences";

export {
  DASHBOARD_WIDGET_IDS, DEFAULT_PAGE_OPTIONS, DEFAULT_PAGE_REQUIRED_PERMISSION,
  defaultUserPreferences, normalizeDefaultPage, normalizeUserPreferences,
  getAvailableDefaultPageOptions, normalizeUserPreferencesForAllowedDefaultPages,
  type DashboardWidgetId, type DefaultPageOption, type UserPreferences,
} from "@/lib/settings/user-preferences";
export { normalizeUserPreferencesForRoles, normalizeUserPreferencesForSession } from "@/lib/auth/user-preferences";

/**
 * Widget display labels (zh) — used by the customize toolbar.
 * Keep in sync with `DASHBOARD_WIDGET_IDS`. These are intentionally
 * a Record (not a type) so a missing label surfaces a TS error if a
 * new widget is added without one.
 */
export const DASHBOARD_WIDGET_LABELS: Record<DashboardWidgetId, string> = {
  "server-status": "dashboard.widget.serverStatus",
  "quick-links": "dashboard.widget.quickLinks",
  analytics: "dashboard.widget.analytics",
  "audit-log": "dashboard.widget.auditLog",
};
