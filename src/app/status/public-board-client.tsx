"use client";

/**
 * Anonymous status board (client part). The server renders the first page
 * from the same projection; this component keeps it fresh by polling
 * `/api/status/board` — the only endpoint it calls.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ArrowDown, ArrowUp, Search } from "@/components/icons";
import { LanguageToggle } from "@/components/language-toggle";
import { ToggleChip } from "@/components/page-shell";
import { Notice, SegmentedControl } from "@/components/ui-primitives";
import { ThemeToggle } from "@/components/theme-toggle";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { UI_INPUT } from "@/lib/ui/classes";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { api, ApiError } from "@/lib/http/api-client";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatAge } from "@/lib/public-status/format";
import { BOARD_SORTS, BOARD_STATUS_FILTERS, DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS, boardLinkSuffix, parseBoardQuery } from "@/lib/public-status/query";
import type { PublicBoardResponse } from "@/lib/public-status/types";
import { NodeCard } from "./board-node-card";
import { NodeTable } from "./board-node-table";
import { BoardSummary, SUMMARY_TILES, type SummaryTile } from "./board-summary";
import { PUBLIC_POLLING, accentStyle } from "./public-board-parts";

const VIEW_KEY = "vch.publicStatus.view";
const TILES_KEY = "vch.publicStatus.hiddenTiles";
const URL_DEFAULTS = { q: "", group: "", status: "all", sort: "default", dir: "asc", page: "1", pageSize: String(DEFAULT_PAGE_SIZE) };


function readView(storage: Storage): "cards" | "table" | null {
  const value = storage.getItem(VIEW_KEY);
  return value === "cards" || value === "table" ? value : null;
}

/** Summary tiles this visitor hid, as a stable comma-separated snapshot. */
function readHiddenTiles(storage: Storage): string {
  const known: readonly string[] = SUMMARY_TILES;
  return (storage.getItem(TILES_KEY) ?? "").split(",").filter((tile) => known.includes(tile)).join(",");
}

type BoardProps = {
  initial: PublicBoardResponse;
  preview: boolean;
  signedIn: boolean;
  /** A signed-in platform administrator: the board offers its settings page. */
  canManageBoard?: boolean;
};

export function PublicBoardClient(props: BoardProps) {
  const [closed, setClosed] = useState(false);
  const { t } = useI18n();
  return closed ? <Notice tone="warning" role="alert">{t("publicStatus.closedWhileViewing")}</Notice>
    : <LiveBoard {...props} withdraw={setClosed} />;
}

type LiveBoardProps = BoardProps & { withdraw: (closed: boolean) => void };

function usePublicBoard({ initial, preview, withdraw }: LiveBoardProps) {
  const { t, locale } = useI18n();
  const fieldId = useId();
  // Start from the query the server rendered: the first render matches its HTML.
  const { state: urlState, patch } = useUrlQueryState(URL_DEFAULTS, {
    ...initial.query,
    page: String(initial.query.page),
    pageSize: String(initial.query.pageSize),
  });
  const query = useMemo(() => parseBoardQuery(urlState), [urlState]);
  const linkSuffix = boardLinkSuffix(query, preview);
  const [searchText, setSearchText] = useState(query.q);
  const storedView = useBrowserStorageSnapshot(VIEW_KEY, readView, null);
  const hiddenRaw = useBrowserStorageSnapshot(TILES_KEY, readHiddenTiles, "");
  const hiddenTiles = useMemo(() => new Set((hiddenRaw ? hiddenRaw.split(",") : []) as SummaryTile[]), [hiddenRaw]);
  const searchRef = useRef<HTMLInputElement>(null);
  const [nowMs, setNowMs] = useState(() => Date.parse(initial.generatedAt));

  const polling = useResourcePolling({
    key: linkSuffix,
    initialData: initial,
    intervalSeconds: initial.site.refreshSeconds,
    ...PUBLIC_POLLING,
    fetcher: async (signal) => {
      try {
        return await api.get<PublicBoardResponse>(`/api/status/board${linkSuffix}`, { signal, cache: "no-store" });
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && error.status === 404) withdraw(true);
        throw error;
      }
    },
  });
  const board = polling.data ?? initial;
  const refreshedAt = polling.updatedAt ?? Date.parse(initial.generatedAt);
  // The rows still describe the last response while a page is loading.
  // Navigate from the requested page, bounded by the latest page count.
  const requestedPage = Math.min(query.page, board.totalPages);
  const site = board.site;
  const view = storedView ?? site.defaultView;

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  // "/" jumps to the search field, as on Komari and most dashboards.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector("[data-modal-overlay]")) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  // Debounced search → URL (resets to the first page).
  useEffect(() => {
    if (searchText.trim() === query.q) return;
    const timer = setTimeout(() => patch({ q: searchText.trim(), page: "1" }), 300);
    return () => clearTimeout(timer);
  }, [searchText, query.q, patch]);

  const setView = (next: "cards" | "table") => writeLocalStorageValue(VIEW_KEY, next);
  const setHiddenTiles = (next: SummaryTile[]) => writeLocalStorageValue(TILES_KEY, next.join(","));
  const filtersActive = query.q !== "" || query.group !== "" || query.status !== "all";
  const clearFilters = () => {
    setSearchText("");
    patch({ q: "", group: "", status: "all", page: "1" });
  };
  const firstIndex = board.filteredTotal === 0 ? 0 : (board.query.page - 1) * board.query.pageSize + 1;
  const lastIndex = Math.min(board.filteredTotal, board.query.page * board.query.pageSize);
  const metricSortable = (key: string) => key === "default" || key === "name" || key === "status" || site.metrics.includes(key);
  const title = site.title || t("publicStatus.defaultTitle");

  return {
    t, locale, fieldId, patch, query, linkSuffix, searchText, setSearchText, hiddenTiles, searchRef,
    nowMs, polling, board, refreshedAt, requestedPage, site, view, setView, setHiddenTiles,
    filtersActive, clearFilters, firstIndex, lastIndex, metricSortable, title,
  };
}

function LiveBoard(props: LiveBoardProps) {
  const { initial, signedIn, canManageBoard = false, preview } = props;
  const {
    t, locale, fieldId, patch, query, linkSuffix, searchText, setSearchText, hiddenTiles, searchRef,
    nowMs, polling, board, refreshedAt, requestedPage, site, view, setView, setHiddenTiles,
    filtersActive, clearFilters, firstIndex, lastIndex, metricSortable, title,
  } = usePublicBoard(props);

  return (
    <div style={accentStyle(site.accent)} className="flex flex-col gap-5" data-public-board>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--board-accent)]">{t("publicStatus.eyebrow")}</p>
          <h1 className="ui-title-page mt-1">{title}</h1>
          {site.description ? <p className="mt-1 max-w-3xl whitespace-pre-line text-sm text-[var(--text-secondary)]">{site.description}</p> : null}
        </div>
        <div className="flex items-center gap-2">
          <LanguageToggle compact />
          <ThemeToggle compact />
          {signedIn ? (
            <ButtonLink href="/dashboard" variant="outline" size="sm">{t("publicStatus.toDashboard")}</ButtonLink>
          ) : (
            <ButtonLink href="/login?next=%2F" variant="primary" size="sm">{t("publicStatus.signIn")}</ButtonLink>
          )}
        </div>
      </header>

      {preview ? (
        <Notice tone="info" role="note">{t("publicStatus.previewNotice")}</Notice>
      ) : canManageBoard ? (
        <Notice tone="neutral" compact role="note">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t("publicStatus.adminBar")}</span>
            <ButtonLink href="/public-status" size="xs" variant="secondary">{t("publicStatus.adminBarAction")}</ButtonLink>
          </div>
        </Notice>
      ) : null}

      {site.announcement ? (
        <section aria-label={t("publicStatus.announcement")} data-inset className="px-4 py-3">
          <p className="whitespace-pre-line text-sm text-[var(--text-primary)]">{site.announcement}</p>
        </section>
      ) : null}

      {polling.error ? (
        <Notice tone="warning" role="alert">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {t("publicStatus.refreshFailed", { age: formatAge(new Date(refreshedAt).toISOString(), nowMs, locale) })}
              {polling.nextAttemptAt ? `${locale === "en" ? " " : ""}${t("publicStatus.retryIn", { seconds: Math.max(1, Math.round((polling.nextAttemptAt - nowMs) / 1000)) })}` : ""}
            </span>
            <ActionButton size="xs" variant="outline" onClick={polling.refresh} loading={polling.refreshing}>{t("publicStatus.retry")}</ActionButton>
          </div>
        </Notice>
      ) : null}

      {board.platform ? (
        <p className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
          <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-full ${board.platform.overall === "healthy" ? "bg-[var(--success)]" : board.platform.overall === "warning" ? "bg-[var(--warning)]" : "bg-[var(--danger)]"}`} />
          {t("publicStatus.platform", { status: t(`publicStatus.platform.${board.platform.overall}`) })}
        </p>
      ) : null}

      <BoardSummary
        summary={board.summary}
        metrics={site.metrics}
        nowMs={nowMs}
        refreshedAt={refreshedAt}
        generatedAtMs={Date.parse(initial.generatedAt)}
        locale={locale}
        t={t}
        hidden={hiddenTiles}
        onHiddenChange={setHiddenTiles}
      />
      {board.summary.truncated ? (
        <Notice tone="warning" compact role="note">{t("publicStatus.truncated", { count: board.summary.total })}</Notice>
      ) : null}

      {board.summary.total === 0 ? (
        <div data-card className="p-8 text-center">
          <p className="text-base font-medium">{t("publicStatus.empty.title")}</p>
          <p className="mt-1 text-sm text-[var(--text-muted)]">{t(preview ? "publicStatus.empty.adminHint" : "publicStatus.empty.desc")}</p>
        </div>
      ) : (
        <>
          <section aria-label={t("publicStatus.filters")} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[min(100%,16rem)] flex-1">
                <label htmlFor={`${fieldId}-q`} className="sr-only">{t("publicStatus.search")}</label>
                <Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  ref={searchRef}
                  id={`${fieldId}-q`}
                  type="search"
                  className={`${UI_INPUT} pl-9 sm:pr-9`}
                  value={searchText}
                  maxLength={100}
                  placeholder={t("publicStatus.searchPlaceholder")}
                  aria-keyshortcuts="/"
                  onChange={(event) => setSearchText(event.target.value)}
                />
                <kbd aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-[var(--border)] px-1.5 font-mono text-[11px] leading-5 text-[var(--text-muted)] sm:block">/</kbd>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                <label htmlFor={`${fieldId}-status`} className="whitespace-nowrap">{t("publicStatus.statusFilter")}</label>
                <select id={`${fieldId}-status`} className={UI_INPUT} value={query.status} onChange={(event) => patch({ status: event.target.value, page: "1" })}>
                  {BOARD_STATUS_FILTERS.map((status) => (
                    <option key={status} value={status}>{status === "all" ? t("publicStatus.all") : t(`publicStatus.status.${status}`)}</option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                <label htmlFor={`${fieldId}-sort`} className="whitespace-nowrap">{t("publicStatus.sort")}</label>
                <select id={`${fieldId}-sort`} className={UI_INPUT} value={board.query.sort} onChange={(event) => patch({ sort: event.target.value, page: "1" })}>
                  {BOARD_SORTS.filter(metricSortable).map((sort) => (
                    <option key={sort} value={sort}>{t(`publicStatus.sort.${sort}`)}</option>
                  ))}
                </select>
              </div>
              <ActionButton
                variant="outline"
                size="sm"
                aria-label={t(query.dir === "asc" ? "publicStatus.dir.asc" : "publicStatus.dir.desc")}
                onClick={() => patch({ dir: query.dir === "asc" ? "desc" : "asc", page: "1" })}
                icon={query.dir === "asc" ? <ArrowUp size={14} aria-hidden /> : <ArrowDown size={14} aria-hidden />}
              >
                {t(query.dir === "asc" ? "publicStatus.dir.asc" : "publicStatus.dir.desc")}
              </ActionButton>
              <SegmentedControl
                ariaLabel={t("publicStatus.view")}
                value={view}
                onChange={setView}
                size="sm"
                options={[
                  { value: "cards", label: t("publicStatus.view.cards") },
                  { value: "table", label: t("publicStatus.view.table") },
                ]}
              />
            </div>
            {board.summary.groups.length > 0 ? (
              <div className="flex gap-1.5 overflow-x-auto pb-1" role="group" aria-label={t("publicStatus.groups")}>
                <ToggleChip active={query.group === ""} onClick={() => patch({ group: "", page: "1" })}>
                  {t("publicStatus.allGroups", { count: board.summary.total })}
                </ToggleChip>
                {board.summary.groups.map((group) => (
                  <ToggleChip key={group.name} active={query.group === group.name} onClick={() => patch({ group: group.name, page: "1" })}>
                    {group.name} <span className="ml-1 text-[var(--text-muted)]">{group.online}/{group.total}</span>
                  </ToggleChip>
                ))}
              </div>
            ) : null}
            <p className="text-xs text-[var(--text-muted)]" aria-live="polite">
              {t("publicStatus.resultCount", { from: firstIndex, to: lastIndex, filtered: board.filteredTotal, total: board.summary.total })}
              {polling.refreshing ? ` · ${t("publicStatus.refreshing")}` : ""}
            </p>
          </section>

          {board.filteredTotal === 0 ? (
            <div data-card className="flex flex-col items-center gap-3 p-8 text-center">
              <p className="text-sm">{t("publicStatus.noMatch")}</p>
              {filtersActive ? <ActionButton size="sm" variant="outline" onClick={clearFilters}>{t("publicStatus.clearFilters")}</ActionButton> : null}
            </div>
          ) : view === "table" ? (
            <NodeTable nodes={board.nodes} nowMs={nowMs} locale={locale} t={t} metrics={site.metrics} linkSuffix={linkSuffix} />
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
              {board.nodes.map((node) => (
                <NodeCard key={node.id} node={node} nowMs={nowMs} locale={locale} t={t} linkSuffix={linkSuffix} preview={preview} />
              ))}
            </div>
          )}

          {board.filteredTotal > 0 ? (
            <nav aria-label={t("publicStatus.pagination")} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="flex items-center gap-2">
                <ActionButton size="sm" variant="outline" disabled={requestedPage <= 1} onClick={() => patch({ page: String(requestedPage - 1) })}>
                  {t("publicStatus.prev")}
                </ActionButton>
                <span className="text-[var(--text-secondary)]">{t("publicStatus.pageOf", { page: board.query.page, pages: board.totalPages })}</span>
                <ActionButton size="sm" variant="outline" disabled={requestedPage >= board.totalPages} onClick={() => patch({ page: String(requestedPage + 1) })}>
                  {t("publicStatus.next")}
                </ActionButton>
              </div>
              <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                <label htmlFor={`${fieldId}-size`} className="whitespace-nowrap">{t("publicStatus.pageSize")}</label>
                <select id={`${fieldId}-size`} className={UI_INPUT} value={board.query.pageSize} onChange={(event) => patch({ pageSize: event.target.value, page: "1" })}>
                  {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size}>{size}</option>)}
                </select>
              </div>
            </nav>
          ) : null}
        </>
      )}
      <p className="text-center text-xs text-[var(--text-muted)]">{t("publicStatus.footer")}</p>
    </div>
  );
}
