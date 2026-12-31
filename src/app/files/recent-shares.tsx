"use client";

import Link from "next/link";
import { useState } from "react";
import { ButtonLink } from "@/components/action-button";
import { LinkIcon } from "@/components/icons";
import { EmptyState } from "@/components/page-shell";
import { Dialog } from "@/components/ui/dialog";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { buildSearchHref, containingFolderPath } from "@/lib/files/file-links";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";

type RecentShare = {
  id: string;
  name: string | null;
  path: string;
  entryType: "FILE" | "DIRECTORY";
  createdAt: string;
  storageNode: { id: string; name: string };
};

/** Open the shared file in the drive. Public URLs are only returned when created. */
function driveHref({ path, storageNode, entryType }: RecentShare) {
  if (entryType === "DIRECTORY") return buildSearchHref(path, { nodeId: storageNode.id });
  return buildSearchHref(containingFolderPath(path), { nodeId: storageNode.id, q: path.split("/").at(-1)! });
}

export function RecentShares({ className }: { className: string }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const url = "/api/share-links?status=active&pageSize=10";
  const { data, loading, error, reload } = useApiResource({
    key: open ? url : null,
    fetcher: signal => api.get<{ shares: RecentShare[] }>(url, { signal }),
  });
  const close = () => setOpen(false);
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        <LinkIcon size={16} className="shrink-0" aria-hidden />
        <span className="truncate">{t("filesPage.drive.recentShares")}</span>
      </button>
      <Dialog open={open} onClose={close} title={t("filesPage.drive.recentShares")}
        footer={<ButtonLink href="/shares" variant="secondary">{t("filesPage.drive.allShares")}</ButtonLink>}>
        {loading ? <InlineLoading label={t("filesBrowserSpa.loading")} />
          : error ? <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void reload() }}>{error}</Notice>
          : !data?.shares.length ? <EmptyState text={t("shares.filteredEmpty")} />
          : <ul className="divide-y divide-[var(--border-subtle)]">
              {data.shares.map(share => (
                <li key={share.id}>
                  <Link href={driveHref(share)} onClick={close} className="block break-all py-3 text-sm">
                    <span className="font-medium">{share.name || share.path}</span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {share.storageNode.name} / {share.path} · {formatDateTime(share.createdAt, locale)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>}
      </Dialog>
    </>
  );
}
