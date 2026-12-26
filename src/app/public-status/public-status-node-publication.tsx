"use client";

import { useCallback, useId, useMemo, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge, Notice } from "@/components/ui-primitives";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatAge } from "@/lib/public-status/format";
import { NODE_PUBLICATION_BATCH_MAX } from "@/lib/public-status/types";
import type { AdminNodeFilter, AdminNodeRow } from "@/lib/public-status/nodes-admin";
import { UI_INPUT } from "@/lib/ui/classes";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { errorText, type T } from "./public-status-admin-parts";
import { EditDialog, editStateFor, publicationBadge, type EditState } from "./public-status-node-editor";

/* ── Node publication ──────────────────────────────────────────── */

type ListResponse = { total: number; rows: AdminNodeRow[]; page: number; pageSize: number };

const PAGE_SIZE = 25;

/** The server list's name for how the platform reaches a server; a direct Windows server has RDP and nothing samples it. */
function channelLabels(row: AdminNodeRow, t: T): string[] {
  if (row.managementMode === "AGENT") return [t("serversPage.management.agent")];
  if (row.operatingSystem === "WINDOWS") return [t("serversPage.management.directWindows"), t("publicStatusAdmin.nodes.noMetrics")];
  return [t("serversPage.management.direct")];
}

function usePublishedNodes(t: T) {
  const { locale } = useI18n();
  const fieldId = useId();
  const [q, setQ] = useState("");
  const query = useDebouncedValue(q.trim(), 300);
  const [filter, setFilter] = useState<AdminNodeFilter>("all");
  const [page, setPage] = useState(1);
  // Another search starts on its first page.
  const [searchedQuery, setSearchedQuery] = useState(query);
  if (searchedQuery !== query) {
    setSearchedQuery(query);
    setPage(1);
  }
  // The rows, not only their ids: the selection outlives the page it was made on, and the confirmation of
  // "publish with server names" has to name every server it will make public.
  const [selected, setSelected] = useState<Map<string, AdminNodeRow>>(new Map());
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Loading is "what is asked for has not been answered yet": paging, filtering and searching show it like a
  // reload does, and it cannot stay on (it was a flag only the reload set).
  const list = useApiResource<ListResponse>({
    key: JSON.stringify([query, filter, page]),
    fetcher: (signal) => {
      const params = new URLSearchParams({ q: query, filter, page: String(page), pageSize: String(PAGE_SIZE) });
      return api.get<ListResponse>(`/api/admin/public-status/nodes?${params}`, { signal });
    },
    keepPreviousData: true,
    onSuccess: (result) => {
      // A batch under a filter can empty the last page: go to the last one there is.
      const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
      if (page > lastPage) {
        setPage(lastPage);
        return;
      }
      setNowMs(Date.now());
      setSelected((current) => {
        const fresh = result.rows.filter((row) => current.has(row.serverId));
        if (fresh.length === 0) return current;
        const next = new Map(current);
        for (const row of fresh) next.set(row.serverId, row);
        return next;
      });
    },
  });
  const { data, loading, error } = list;
  const { reload: reloadList } = list;
  const reload = useCallback(() => void reloadList(), [reloadList]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.serverId));
  const exceedsLimit = selected.size + rows.filter(row => !selected.has(row.serverId)).length > NODE_PUBLICATION_BATCH_MAX;
  const lastSample = (row: AdminNodeRow) => row.lastSampleAt ? formatAge(row.lastSampleAt, nowMs, locale) : t("publicStatus.node.neverSampled");
  const toggle = (row: AdminNodeRow) => setSelected((prev) => {
    const next = new Map(prev);
    if (!next.delete(row.serverId)) next.set(row.serverId, row);
    return next;
  });

  return {
    fieldId, q, setQ, query, filter, setFilter, page, setPage, selected, setSelected, data, loading,
    error, reload, rows, totalPages, allSelected, exceedsLimit, lastSample, toggle,
  };
}

export function NodePublication({ metrics, t }: { metrics: string[]; t: T }) {
  const { addToast } = useToast();
  const {
    fieldId, q, setQ, query, filter, setFilter, page, setPage, selected, setSelected, data, loading,
    error, reload, rows, totalPages, allSelected, exceedsLimit, lastSample, toggle,
  } = usePublishedNodes(t);
  const [editing, setEditing] = useState<EditState | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<AdminNodeRow[] | null>(null);

  const batch = async (action: "publish" | "publish_named" | "unpublish" | "maintenance_on" | "maintenance_off") => {
    const targets = action === "publish_named" ? confirmation : [...selected.values()];
    if (!targets?.length) return;
    setBusy(true);
    try {
      const result = await api.post<{ changed: number; skipped: string[] }>("/api/admin/public-status/nodes", {
        action, serverIds: targets.map(row => row.serverId),
        expectedOwners: Object.fromEntries(targets.map(row => [row.serverId, row.teamId ?? null])),
        ...(action === "publish_named" && { expectedServerNames: Object.fromEntries(unnamed.map(row => [row.serverId, row.serverName])) }),
      });
      addToast(result.skipped.length ? "warning" : "success", t("publicStatusAdmin.batch.result", { changed: result.changed, skipped: result.skipped.length }));
      setSelected(new Map());
      setConfirmation(null);
      reload();
    } catch (err) {
      addToast("error", errorText(err));
    } finally {
      setBusy(false);
    }
  };
  // Servers among the selection that would go public under their server name, on any page.
  const unnamed = (confirmation ?? []).filter((row) => !row.publication?.displayName.trim());

  return (
    <section data-card className="flex flex-col gap-4 p-5" aria-labelledby="nodes-title">
      <div>
        {/* The list ignores the customer picked in the sidebar: every customer's servers can be published. */}
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="nodes-title" className="ui-title-section">{t("publicStatusAdmin.nodes.title")}</h2>
          <Badge tone="neutral">{t("common.scope.wholePlatform")}</Badge>
        </div>
        <p className="mt-1 text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.nodes.desc")}</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs text-[var(--text-muted)]">
          <label htmlFor={`${fieldId}-q`}>{t("publicStatusAdmin.nodes.search")}</label>
          <input id={`${fieldId}-q`} type="search" className={UI_INPUT} value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
        </div>
        <div className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">
          <label htmlFor={`${fieldId}-filter`}>{t("publicStatusAdmin.nodes.filter")}</label>
          <select id={`${fieldId}-filter`} className={UI_INPUT} value={filter} onChange={(e) => { setFilter(e.target.value as AdminNodeFilter); setPage(1); }}>
            {(["all", "published", "unpublished", "attention"] as const).map((value) => (
              <option key={value} value={value}>{t(`publicStatusAdmin.filter.${value}`)}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("publicStatusAdmin.batch.label")}>
        <span className="text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.batch.selected", { count: selected.size })} / {NODE_PUBLICATION_BATCH_MAX}</span>
        <ActionButton size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => batch("publish")}>{t("publicStatusAdmin.batch.publish")}</ActionButton>
        <ActionButton size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => setConfirmation([...selected.values()])}>{t("publicStatusAdmin.batch.publishNamed")}</ActionButton>
        <ActionButton size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => batch("unpublish")}>{t("publicStatusAdmin.batch.unpublish")}</ActionButton>
        <ActionButton size="sm" variant="ghost" disabled={!selected.size || busy} onClick={() => batch("maintenance_on")}>{t("publicStatusAdmin.batch.maintenanceOn")}</ActionButton>
        <ActionButton size="sm" variant="ghost" disabled={!selected.size || busy} onClick={() => batch("maintenance_off")}>{t("publicStatusAdmin.batch.maintenanceOff")}</ActionButton>
      </div>
      <p className="text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.batch.hint")}</p>
      {error ? <Notice tone="danger" action={{ label: t("publicStatus.retry"), onClick: reload }}>{error}</Notice> : null}
      <div className="relative overflow-x-auto">
        <table className="w-full text-left text-sm max-md:block md:min-w-[720px]">
          <caption className="sr-only">{t("publicStatusAdmin.nodes.title")}</caption>
          <thead className="text-xs text-[var(--text-muted)]">
            <tr className="max-md:[&>th:not(:first-child)]:hidden">
              <th scope="col" className="md:w-8 md:px-2 md:py-2">
                <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-0">
                  <input
                    type="checkbox"
                    aria-label={t("publicStatusAdmin.nodes.selectAll")}
                    checked={allSelected}
                    disabled={busy || (!allSelected && exceedsLimit)}
                    onChange={() => setSelected((prev) => {
                      const next = new Map(prev);
                      for (const row of rows) {
                        if (allSelected) next.delete(row.serverId);
                        else next.set(row.serverId, row);
                      }
                      return next;
                    })}
                  />
                  <span className="md:hidden">{t("publicStatusAdmin.nodes.selectAll")}</span>
                </label>
              </th>
              <th scope="col" className="px-2 py-2 font-medium">{t("publicStatusAdmin.nodes.server")}</th>
              <th scope="col" className="px-2 py-2 font-medium">{t("publicStatusAdmin.nodes.publicName")}</th>
              <th scope="col" className="px-2 py-2 font-medium">{t("publicStatusAdmin.nodes.state")}</th>
              <th scope="col" className="px-2 py-2 font-medium">{t("publicStatusAdmin.nodes.lastSample")}</th>
              <th scope="col" className="px-2 py-2 font-medium"><span className="sr-only">{t("publicStatusAdmin.nodes.actions")}</span></th>
            </tr>
          </thead>
          <tbody className="max-md:block">
            {rows.map((row) => (
              <tr key={row.serverId} className="border-t border-[var(--border-subtle)] max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:gap-2 max-md:py-3" data-admin-node={row.serverId}>
                <td colSpan={2} className="md:px-2 md:py-2">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 md:gap-4">
                    <input type="checkbox" aria-label={t("publicStatusAdmin.nodes.select", { name: row.serverName })} checked={selected.has(row.serverId)}
                      className="shrink-0 max-md:size-5" disabled={busy || (selected.size >= NODE_PUBLICATION_BATCH_MAX && !selected.has(row.serverId))} onChange={() => toggle(row)} />
                    <span className="min-w-0 break-words">
                      <span className="block font-medium">{row.serverName}</span>
                      <span className="block text-xs text-[var(--text-muted)]">
                        {[row.customerName ?? t("publicStatusAdmin.nodes.platformOwned"), ...channelLabels(row, t), row.enabled ? null : t("publicStatusAdmin.nodes.disabled")].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </label>
                </td>
                <td className="break-words max-md:col-start-1 max-md:row-start-2 md:px-2 md:py-2">
                  <span className="block text-xs text-[var(--text-muted)] md:hidden">{t("publicStatusAdmin.nodes.publicName")}</span>
                  {row.publication ? (
                    <>
                      <span className="block">{row.publication.displayName}</span>
                      <span className="block text-xs text-[var(--text-muted)]">{[row.publication.region, row.publication.groupName].filter(Boolean).join(" · ")}</span>
                    </>
                  ) : (
                    <span className="block text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.nodes.notConfigured")}</span>
                  )}
                </td>
                <td className="max-md:col-start-2 max-md:row-start-1 max-md:text-right md:px-2 md:py-2">
                  {publicationBadge(row, t)}
                  <span className="block text-xs text-[var(--text-muted)] md:hidden">{lastSample(row)}</span>
                </td>
                <td className="hidden px-2 py-2 text-xs text-[var(--text-muted)] md:table-cell">{lastSample(row)}</td>
                <td className="text-right md:px-2 md:py-2">
                  <div className="flex justify-end gap-1">
                    {row.publication?.published && !row.publication.hiddenReason ? (
                      <ButtonLink href={`/status/nodes/${row.publication.publicId}`} variant="ghost" size="xs" className="max-md:min-h-11 max-md:min-w-11" external>{t("publicStatusAdmin.nodes.view")}</ButtonLink>
                    ) : null}
                    <ActionButton size="xs" variant="outline" className="max-md:min-h-11" onClick={() => setEditing(editStateFor(row))}>{t("publicStatusAdmin.nodes.edit")}</ActionButton>
                  </div>
                </td>
              </tr>
            ))}
            {!loading && !error && rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-2 py-6 text-center text-sm text-[var(--text-muted)]">
                  {/* No server at all is a different answer from a search that matched none: it needs a server first. */}
                  {query === "" && filter === "all" ? (
                    <div className="flex flex-col items-center gap-3">
                      <span>{t("publicStatusAdmin.nodes.noServers")}</span>
                      <ButtonLink href="/servers" size="sm" variant="secondary">{t("publicStatusAdmin.nodes.addServer")}</ButtonLink>
                    </div>
                  ) : t("publicStatusAdmin.nodes.empty")}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <nav className="flex flex-wrap items-center gap-2 text-sm" aria-label={t("publicStatus.pagination")}>
        <ActionButton size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("publicStatus.prev")}</ActionButton>
        <span className="text-[var(--text-secondary)]">{t("publicStatusAdmin.nodes.pageOf", { page, pages: totalPages, total: data?.total ?? 0 })}</span>
        <ActionButton size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>{t("publicStatus.next")}</ActionButton>
        {loading ? <span className="text-xs text-[var(--text-muted)]" role="status">{t("publicStatus.refreshing")}</span> : null}
      </nav>
      <ConfirmDialog
        open={confirmation !== null}
        title={t("publicStatusAdmin.batch.publishNamedTitle", { count: confirmation?.length ?? 0 })}
        description={
          <>
            <span className="block">{t("publicStatusAdmin.batch.publishNamedDesc")}</span>
            {unnamed.length ? (
              <span className="mt-2 block max-h-52 overflow-auto break-words text-xs">
                {t("publicStatusAdmin.batch.publishNamedList", { names: unnamed.map(row => row.serverName).join(t("common.listSeparator")) })}
              </span>
            ) : null}
          </>
        }
        cancelLabel={t("publicStatusAdmin.cancel")}
        confirmLabel={t("publicStatusAdmin.batch.publishNamedConfirm")}
        busy={busy}
        onCancel={() => setConfirmation(null)}
        onConfirm={() => void batch("publish_named")}
      />
      {editing ? (
        <EditDialog
          state={editing}
          metrics={metrics}
          t={t}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            // Only the dialog that saved closes.
            setEditing((current) => (current === saved ? null : current));
            addToast("success", t("publicStatusAdmin.edit.saved"));
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
