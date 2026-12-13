import type { DashboardWidgetId } from "@/lib/settings/user-preferences";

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
