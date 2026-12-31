"use client";

import { useState } from "react";
import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { Disclosure } from "@/components/ui/disclosure";
import type { listRecoveryPoints } from "@/lib/backup/recovery-points";
import { formatDateTime } from "@/lib/datetime/format";
import { formatBytes } from "@/lib/format/bytes";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { serverDetailsHref } from "@/lib/ui/deep-links";

type RecoveryPage = Awaited<ReturnType<typeof listRecoveryPoints>>;

export function ServerRecoveryPoints() {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const url = `/api/backups?view=recovery&page=${page}`;
  const { data, error, loading, reload } = useApiResource({
    key: open ? url : null,
    fetcher: signal => api.get<RecoveryPage>(url, { signal }),
  });
  return (
    <Disclosure className="mb-5" title={t("backupsPage.recovery.title")} description={t("backupsPage.recovery.description")}
      defaultOpen={open} onToggle={event => setOpen(event.currentTarget.open)}>
      {loading && <InlineLoading label={t("common.loading")} />}
      {error && <Notice tone="danger" compact>{error}</Notice>}
      {data?.rows.length === 0 && <p className="text-sm text-[var(--text-muted)]">{t("backupsPage.recovery.empty")}</p>}
      <ul className="grid gap-3">
        {data?.rows.map(({ id, name, point, incomplete }) => (
          <li key={id} className="grid gap-1 text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            <Link className="w-fit text-sm font-medium text-[var(--accent)] hover:underline"
              href={serverDetailsHref(id, point?.recordId)}>{name}</Link>
            {point ? (
              <p>{formatDateTime(point.finished, locale)} · {labelOr(t, `vpsBackup.preset.${point.backupType}`, point.backupType)}
                {" · "}{formatBytes(point.size)} · {t(point.source === "local" ? "backupsPage.vps.localArchive" : "backupsPage.vps.offsiteCopy")}</p>
            ) : !incomplete && <p>{t("backupsPage.recovery.none")}</p>}
            {incomplete && <p className="text-[var(--warning)]">{t("backupsPage.recovery.incomplete")}</p>}
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        {page > 1 && <ActionButton size="sm" variant="secondary" onClick={() => setPage(page - 1)}>{t("common.pagination.previous")}</ActionButton>}
        {data?.hasMore && <ActionButton size="sm" variant="secondary" onClick={() => setPage(page + 1)}>{t("common.pagination.next")}</ActionButton>}
        <ActionButton size="sm" variant="ghost" disabled={loading} onClick={() => void reload()}>{t("common.refresh")}</ActionButton>
      </div>
    </Disclosure>
  );
}
