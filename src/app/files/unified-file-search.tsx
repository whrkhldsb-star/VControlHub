"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { ContentSearchResponse } from "@/lib/files/content-search";
import { useI18n } from "@/lib/i18n/use-locale";
import { buildNodeDownloadHref, buildSearchHref } from "@/lib/files/file-links";
import { api } from "@/lib/http/api-client";
import { isAbortError } from "@/lib/errors/adapters";
import { describeFailure } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { Notice, SegmentedControl } from "@/components/ui-primitives";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { IndexCoverageNotice } from "./index-coverage-notice";

export type ContentSearchHit = ContentSearchResponse["results"][number];

// Content search also reads unindexed files, which have no file-entry id.
function matchPreviewHref({ nodeId, nodeDriver, relativePath }: ContentSearchHit, line: number) {
  const params = new URLSearchParams({
    href: buildNodeDownloadHref(nodeDriver, nodeId, relativePath),
    name: relativePath.split("/").at(-1) ?? relativePath,
    type: "text/plain",
    driver: nodeDriver,
    nodeId,
    relativePath,
    line: String(line),
  });
  return `/files/preview?${params}`;
}

export type ContentSearchState = {
  results: ContentSearchHit[];
  loading: boolean;
  error: string;
  incomplete?: boolean;
  truncated: boolean;
  /** The query the shown results answer; "" before the first search. */
  lastQuery: string;
};

/**
 * Full-text search requests. A newer search, `reset` and unmount each abort
 * the request in flight, and an answer that arrives late is dropped, so the
 * results always belong to the newest query.
 */
export function useContentSearch({ nodeId, searchPath }: { nodeId?: string; searchPath?: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<ContentSearchState>({ results: [], loading: false, error: "", truncated: false, lastQuery: "" });
  const scope = JSON.stringify([nodeId, searchPath]);
  const [previousScope, setPreviousScope] = useState(scope);
  if (scope !== previousScope) {
    setPreviousScope(scope);
    setState({ results: [], loading: false, error: "", truncated: false, lastQuery: "" });
  }
  const abortRef = useRef<AbortController | null>(null);
  const requestRef = useRef(0);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    requestRef.current += 1;
    setState({ results: [], loading: false, error: "", truncated: false, lastQuery: "" });
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
    requestRef.current += 1;
  }, [scope]);

  const run = useCallback((query: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestRef.current;
    setState({ results: [], loading: true, error: "", truncated: false, lastQuery: query });
    void (async () => {
      try {
        const params = new URLSearchParams({ q: query });
        if (nodeId) params.set("nodeId", nodeId);
        if (searchPath) params.set("path", searchPath);
        const data: ContentSearchResponse = await api.get(`/api/files/search-content?${params}`, { signal: controller.signal });
        if (requestId !== requestRef.current) return;
        setState({ results: data.results, loading: false, error: "", truncated: data.truncated, incomplete: data.incomplete, lastQuery: query });
      } catch (error) {
        if (isAbortError(error) || requestId !== requestRef.current) return;
        // With the server's reason: too many searches, a query it does not take, a node it cannot read.
        setState({ results: [], loading: false, error: describeFailure(t("filesBrowserSpa.contentSearchError"), error), truncated: false, lastQuery: query });
      }
    })();
  }, [nodeId, searchPath, t]);

  return { state, run, reset };
}

/** Matches of a content search, with their snippets. */
export function ContentSearchResults({ state, onOpen }: {
  state: ContentSearchState;
  /** The file name opens the folder. Each snippet opens its source line. */
  onOpen?: (hit: ContentSearchHit) => void;
}) {
  const { t } = useI18n();
  if (state.error) return <Notice tone="danger" compact>{state.error}</Notice>;
  if (state.loading || !state.lastQuery) return null;
  if (state.results.length === 0 && !state.incomplete && !state.truncated) {
    return <p className="text-xs text-[var(--text-muted)]">{t("filesBrowserSpa.contentSearchNoResults", { query: state.lastQuery })}</p>;
  }
  return (
    <div className="space-y-2">
      {(state.incomplete || state.truncated) && <Notice tone="warning" compact>{t("filesBrowserSpa.contentSearchIncomplete")}</Notice>}
      <p className="text-xs text-[var(--text-secondary)]">
        {t(state.truncated ? "filesBrowserSpa.contentSearchResultsTruncated" : "filesBrowserSpa.contentSearchResults", { query: state.lastQuery, count: state.results.length })}
      </p>
      {state.results.map((hit, idx) => (
        <div key={`${hit.nodeId}-${hit.relativePath}-${idx}`} data-inset className="p-3">
          <div className="mb-1.5 flex min-w-0 items-center gap-2">
            <StatusBadge size="sm" tone="neutral">{hit.nodeName}</StatusBadge>
            {onOpen ? (
              <button type="button" onClick={() => onOpen(hit)} className="min-w-0 truncate text-left text-sm font-medium text-[var(--text-primary)] hover:text-[var(--accent)]">
                {hit.relativePath || hit.filePath}
              </button>
            ) : (
              <span className="truncate text-sm font-medium text-[var(--text-primary)]">{hit.relativePath || hit.filePath}</span>
            )}
          </div>
          <div className="space-y-1">
            {hit.snippets.map((snippet, i) => {
              const line = hit.lineNumbers?.[i];
              if (!line) return <pre key={i} className="whitespace-pre-wrap break-all text-xs">{snippet}</pre>;
              return (
                <Link key={line} prefetch={false} href={matchPreviewHref(hit, line)}
                  className="flex items-start gap-3 rounded-lg bg-[var(--surface-subtle)] p-2 text-xs hover:underline">
                  <span className="shrink-0 font-medium text-[var(--accent)]">{t("textPreview.lineNumber", { line })}</span>
                  <code className="min-w-0 whitespace-pre-wrap break-all text-[var(--text-secondary)]">{snippet}</code>
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Unified search bar for the search subpage: one input, a mode selector
 * (filename / content) and, for filenames, a scope selector (current folder /
 * everything). Filename searches go to `onFilenameSearch`; content searches
 * run here and list their matches below.
 */
export function UnifiedFileSearch({
  searchInput,
  onSearchInputChange,
  onFilenameSearch,
  nodeId,
  searchPath,
  initialScope = "all",
  inputRef,
}: {
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  onFilenameSearch: (scope: "current" | "all") => void;
  nodeId?: string;
  searchPath?: string;
  initialScope?: "current" | "all";
  /** Allows the browser shell to implement the familiar `/` shortcut. */
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const [mode, setMode] = useState<"filename" | "content">("filename");
  const [scope, setScope] = useState<"current" | "all">(initialScope);
  // The all-nodes root contains node names, not files. A folder scope
  // only makes sense once there is a concrete node to browse.
  const hasDirectory = Boolean(nodeId || searchPath);
  const content = useContentSearch({ nodeId, searchPath });

  const changeMode = (nextMode: "filename" | "content") => {
    if (nextMode === mode) return;
    content.reset();
    setMode(nextMode);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          size="sm"
          ariaLabel={t("filesBrowserSpa.searchModeLabel")}
          value={mode}
          onChange={changeMode}
          options={[
            { value: "filename", label: t("filesPage.nameMode") },
            { value: "content", label: t("filesPage.textMode") },
          ]}
        />
        {mode === "filename" && hasDirectory && (
          <SegmentedControl
            size="sm"
            ariaLabel={t("filesBrowserSpa.searchScopeLabel")}
            value={scope}
            onChange={setScope}
            options={[
              { value: "current", label: `${t("filesPage.searchScope.current")} /${searchPath ?? ""}` },
              { value: "all", label: t("filesPage.searchScope.all") },
            ]}
          />
        )}
      </div>

      {mode === "content" && <p className="text-xs text-[var(--text-muted)]">{t("filesPage.textEligible")}</p>}
      {/* A filename search reads the file index: say so, and offer to index the subfolders it has not seen. */}
      {mode === "filename" && <IndexCoverageNotice key={JSON.stringify([nodeId, searchPath])} nodeId={nodeId} path={nodeId ? searchPath : undefined} />}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const query = searchInput.trim();
          // Enter on an emptied box leaves the search, as in the drive: the last content results stayed.
          if (!query) {
            content.reset();
            return;
          }
          if (mode === "filename") onFilenameSearch(hasDirectory ? scope : "all");
          else content.run(query);
        }}
        className="flex flex-col gap-2 sm:flex-row sm:items-end sm:gap-3"
      >
        <div className="flex flex-1 flex-col gap-1">
          <label htmlFor="files-search-query" className={UI_LABEL}>
            {mode === "filename" ? t("filesBrowserSpa.searchFileName") : t("filesPage.textMode")}
          </label>
          <input
            ref={inputRef}
            id="files-search-query"
            type="search"
            value={searchInput}
            onChange={(e) => onSearchInputChange(e.currentTarget.value)}
            placeholder={mode === "filename" ? "nginx.conf" : "upstream"}
            data-input
            className={cn(UI_INPUT, "px-4")}
          />
        </div>
        {/* Enabled on an emptied box while results are shown: a disabled submit button also stops Enter. */}
        <ActionButton variant="primary" type="submit" disabled={(!searchInput.trim() && !content.state.lastQuery) || content.state.loading}>
          {content.state.loading && mode === "content" ? t("filesBrowserSpa.contentSearching") : t("filesBrowserSpa.searchLabel")}
        </ActionButton>
      </form>

      {mode === "content" ? (
        <ContentSearchResults
          state={content.state}
          // A hit opens its folder in the drive, filtered to the file; it used to be plain text here.
          onOpen={(hit) => router.push(buildSearchHref(hit.relativePath.split("/").slice(0, -1).join("/"), { nodeId: hit.nodeId, q: hit.relativePath.split("/").pop() ?? "" }))}
        />
      ) : null}
    </div>
  );
}
