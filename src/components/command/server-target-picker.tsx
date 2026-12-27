"use client";

import { useId, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { EmptyState } from "@/components/page-shell";
import { Disclosure } from "@/components/ui/disclosure";
import { InlineLoading } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { isImeComposition } from "@/lib/ui/keyboard";
import { loadServerOperationTargets, type ServerOperationTargets } from "@/components/command/inventory-actions";
import { ServerTargetStatus } from "@/components/command/server-target-status";
import { ReachableFirst } from "@/components/command/reachable-first";

export type ServerTarget = ServerOperationTargets["rows"][number];
const TARGET_GRID = "grid gap-2 sm:grid-cols-2 xl:grid-cols-3";

/** A selection spans filters and pages. A host hidden by the current search can still be removed. */
export function SelectedServerTargets({ selected, onChange }: {
  selected: ServerTarget[];
  onChange: (rows: ServerTarget[]) => void;
}) {
  const { t } = useI18n();
  return (
    <ul className="max-h-64 divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain">
      {selected.map(row => (
        <li key={row.id} className="flex items-center justify-between gap-2 py-2">
          <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
            <span className="font-medium">{row.name}</span>
            <span className="block font-mono text-xs text-[var(--text-muted)]">{row.host}</span>
          </div>
          <ActionButton size="sm" variant="ghost" aria-label={t("serversPage.targets.removeNamed", { name: row.name, host: row.host })}
            onClick={() => onChange(selected.filter(item => item.id !== row.id))}>
            {t("serversPage.targets.remove")}
          </ActionButton>
        </li>
      ))}
    </ul>
  );
}

/** Keeps only the visible slice and explicitly selected rows in the browser. */
export function ServerTargetPicker({ kind, selected, onChange, onEnabledCount }: {
  kind: "command" | "batch" | "deployment";
  selected: ServerTarget[];
  onChange: (rows: ServerTarget[]) => void;
  onEnabledCount?: (count: number) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState("");
  const [request, setRequest] = useState({ query: "", page: 1 });
  const { data, error, loading: pending, reload } = useApiResource<ServerOperationTargets>({
    key: JSON.stringify([kind, request]),
    fetcher: () => loadServerOperationTargets(kind, request),
    keepPreviousData: true,
    onSuccess: (page) => onEnabledCount?.(page.enabledCount),
  });
  const rows = pending || error ? [] : data?.rows ?? [];
  const ids = new Set(selected.map((row) => row.id));
  const selectable = rows.filter((row) => kind === "batch" || row.available);
  const allPageSelected = selectable.length > 0 && selectable.every((row) => ids.has(row.id));
  const elsewhere = selected.length - rows.filter(row => ids.has(row.id)).length;
  const search = () => {
    const query = draft.trim();
    // The same words again: whoever presses the button wants to see what is there now.
    if (query === request.query && request.page === 1) void reload();
    else setRequest({ query, page: 1 });
  };
  return <section aria-label={t("serversPage.command.targetNodes")} aria-busy={pending} className="space-y-3 min-w-0">
    <label htmlFor={id} className="ui-label block">{t("serversPage.inventory.search")}</label>
    <div className="flex gap-2">
      <input id={id} type="search" maxLength={200} className={`${UI_INPUT} min-w-0 flex-1`} value={draft}
        onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (isImeComposition(event)) return;
          if (event.key === "Enter") { event.preventDefault(); search(); }
        }} />
      <ActionButton variant="secondary" onClick={search}>{t("serversPage.targets.search")}</ActionButton>
    </div>
    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
      <ActionButton variant="secondary" disabled={pending || !selectable.length} aria-pressed={allPageSelected}
        onClick={() => {
          const next = new Map(selected.map((row) => [row.id, row]));
          for (const row of selectable) { if (allPageSelected) next.delete(row.id); else next.set(row.id, row); }
          onChange([...next.values()]);
        }}>{t(allPageSelected ? "serversPage.targets.clearPage" : "serversPage.targets.selectPage")}</ActionButton>
      <ActionButton variant="secondary" disabled={!selected.length} onClick={() => onChange([])}>{t("serversPage.command.deselectAll")}</ActionButton>
      <span role="status">{t("serversPage.targets.summary", { count: selected.length, total: data?.total ?? 0 })}</span>
    </div>
    {selected.length > 0 ? (
      <Disclosure variant="inset" title={t("serversPage.targets.review")}
        description={!pending && !error && elsewhere > 0 ? t("serversPage.targets.outside", { count: elsewhere }) : undefined}>
        <SelectedServerTargets selected={selected} onChange={onChange} />
      </Disclosure>
    ) : null}
    {pending ? <InlineLoading label={t("common.loading")} /> : error ? <div role="alert">
      <p>{t("serversPage.inventory.loadFailed")}</p>
      <ActionButton variant="secondary" onClick={reload}>{t("common.retry")}</ActionButton>
    </div> : !rows.length ? <EmptyState text={t("serversPage.inventory.noResults")} /> : <div className={TARGET_GRID}>
      {/* A batch edits profiles and takes every server; a command or deployment lists the ones it can reach first. */}
      <ReachableFirst fold={kind !== "batch"} rows={rows} chosen={(rowId) => ids.has(rowId)} gridClassName={TARGET_GRID}>{(row) => <div key={row.id} data-card className="min-w-0 p-3 text-sm">
        <label className="flex items-start gap-3">
        <input type="checkbox" checked={ids.has(row.id)} disabled={kind !== "batch" && !row.available}
          className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]" onChange={(event) => onChange(event.target.checked
            ? [...selected.filter((item) => item.id !== row.id), row] : selected.filter((item) => item.id !== row.id))} />
        <span className="min-w-0">
          <span className="block truncate font-medium">{row.name}</span>
          <span className="block truncate font-mono text-xs text-[var(--text-muted)]">{row.host}</span>
          {kind === "batch" && <span className="text-xs text-[var(--text-muted)]">{t(row.enabled ? "serversPage.batchPanel.enabled" : "serversPage.batchPanel.disabled")}</span>}
        </span>
        </label>
        {kind !== "batch" && <ServerTargetStatus serverId={row.id} reason={row.reason} />}
      </div>}</ReachableFirst>
    </div>}
    {data && !error && <nav aria-label={t("common.pagination.label")} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3 text-sm">
      <ActionButton variant="secondary" disabled={pending || data.page <= 1} onClick={() => setRequest({ ...request, page: data.page - 1 })}>{t("common.pagination.previous")}</ActionButton>
      <span>{data.page} / {Math.max(1, Math.ceil(data.total / data.pageSize))}</span>
      <ActionButton variant="secondary" disabled={pending || data.page * data.pageSize >= data.total} onClick={() => setRequest({ ...request, page: data.page + 1 })}>{t("common.pagination.next")}</ActionButton>
    </nav>}
  </section>;
}
