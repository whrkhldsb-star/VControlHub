"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { formatBytes } from "@/lib/format/bytes";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { InlineLoading } from "@/components/ui-primitives";
import { useClientName } from "@/lib/ui/use-device-name";

interface AccessLog {
  id: string;
  action: string;
  ip: string | null;
  userAgent: string | null;
  accessedAt: string;
  bytesSent: string | null;
}

export function ShareAccessLogsButton({ shareId }: { shareId: string }) {
  const { t, locale } = useI18n();
  const clientName = useClientName();
  const [open, setOpen] = useState(false);
  const [logs, setLogs] = useState<AccessLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<{ logs: AccessLog[] }>(`/api/shares/${encodeURIComponent(shareId)}/access-logs`);
      // `?? []` rather than a bare assignment: `logs.length` is read on the very
      // next render, so a response without the key (a proxy error page, a future
      // API shape change) turned a failed log fetch into a blank-screen crash
      // instead of an empty list. Every sibling panel already coalesces.
      setLogs(data.logs ?? []);
    } catch (e) {
      setError(getErrorMessage(e, t("sharesPage.accessLogs.error")));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <ActionButton size="sm" variant="secondary"
        onClick={toggle}>
        {t("sharesPage.accessLogs.view")}
      </ActionButton>
      {open && (
        <div data-tile className="mt-2 p-3">
          {loading ? (
            <InlineLoading label={t("sharesPage.accessLogs.loading")} />
          ) : error ? (
            <p className="text-xs text-[var(--danger)]">{error}</p>
          ) : logs.length === 0 ? (
            <p className="text-xs text-[var(--text-muted)]">{t("sharesPage.accessLogs.empty")}</p>
          ) : (
            <div className="max-h-60 overflow-y-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] text-left text-[var(--text-muted)]">
                    <th className="pb-1 pr-3 font-medium">{t("sharesPage.accessLogs.action")}</th>
                    <th className="pb-1 pr-3 font-medium">{t("sharesPage.accessLogs.ip")}</th>
                    <th className="pb-1 pr-3 font-medium max-sm:hidden">{t("sharesPage.report.userAgent")}</th>
                    <th className="pb-1 pr-3 font-medium">{t("sharesPage.accessLogs.time")}</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id} className="border-b border-[var(--border-subtle)] last:border-0">
                      <td className="py-1.5 pr-3">
                        <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                          log.action === "download" ? "bg-[var(--accent-bg)] text-[var(--accent)]"
                          : log.action === "view" ? "bg-[var(--surface-hover)] text-[var(--text-secondary)]"
                          : "bg-[var(--warning-bg)] text-[var(--warning)]"
                        }`}>
                          {t(`sharesPage.accessLogs.action.${log.action}`) !== `sharesPage.accessLogs.action.${log.action}` ? t(`sharesPage.accessLogs.action.${log.action}`) : log.action}
                        </span>
                        {log.bytesSent != null && <span className="ml-2 tabular-nums">{formatBytes(log.bytesSent)}</span>}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-muted)]">{log.ip || "-"}</td>
                      <td className="py-1.5 pr-3 text-[var(--text-muted)] max-sm:hidden" title={log.userAgent || undefined}>{clientName(log.userAgent) ?? "-"}</td>
                      <td className="py-1.5 pr-3 text-[var(--text-muted)]">{formatDateTime(log.accessedAt, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
