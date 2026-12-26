"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { SnippetEditModal } from "./snippet-edit-modal";
import { CreateSnippetModal } from "./create-snippet-modal";
import type { SnippetFormValue } from "./snippet-modal";
import { Search, Plus } from "@/components/icons";
import { EmptyState, ListPanel, PageHeader, Toolbar } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { useClipboardWriter } from "@/lib/hooks/use-copy-feedback";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { RowActions } from "@/components/row-actions-menu";
import { UI_INPUT } from "@/lib/ui/classes";
import { PaginatedList } from "@/components/paginated-list";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { Badge, Notice } from "@/components/ui-primitives";
import { directCommandHref } from "@/lib/ui/deep-links";
import { StarterShelf } from "./starter-shelf";
import type { SnippetOsDialectValue } from "@/lib/snippet/schema";

type Snippet = Omit<SnippetFormValue, "content"> & {
  content?: string;
  contentPreview?: string;
  contentLength?: number;
  /** The server lets this reader change the snippet (its author, or a platform administrator). */
  canEdit?: boolean;
};

type FullSnippet = Snippet & { content: string };
type SnippetAction = "copy" | "edit" | "delete";

type SnippetCardProps = {
  canRun: boolean;
  snippet: Snippet;
  t: (k: string, vars?: Record<string, string | number>) => string;
  onAction: (snippet: Snippet, action: SnippetAction) => void;
};

const SnippetCard = memo(function SnippetCard({ snippet: s, t, onAction, canRun }: SnippetCardProps) {
  const copy = { label: t("snippetsPage.action.copy"), onSelect: () => onAction(s, "copy") };
  return (
    <div data-card className="group p-4 transition hover:bg-[var(--surface-elevated)]">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <h3 className="ui-title-group break-words">{s.title}</h3>
          <Badge>{s.language}</Badge>
          <Badge>{t(`snippetsPage.os.${s.osDialect ?? "ANY"}`)}</Badge>
          {s.isPrivate && <span className="text-xs text-[var(--warning)]">{t("snippetsPage.private")}</span>}
          {s.tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {s.tags.map((tag) => (
                <Badge tone="accent" key={tag}>{tag}</Badge>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          {/* A shared snippet of another author: the server refuses to change it, so nothing offers to. */}
          {s.canEdit === false && (
            <span className="px-2 text-xs text-[var(--text-muted)]" title={t("snippetsPage.readOnlyHint")}>{t("snippetsPage.readOnly")}</span>
          )}
          {/* A snippet is there to be run on servers; whoever may not run commands copies it. */}
          <RowActions
            name={s.title}
            primary={canRun ? { label: t("snippetsPage.run"), href: directCommandHref({ snippetId: s.id }) } : copy}
            items={[
              canRun && copy,
              s.canEdit !== false && { label: t("snippetsPage.action.edit"), onSelect: () => onAction(s, "edit") },
              s.canEdit !== false && { label: t("snippetsPage.action.delete"), onSelect: () => onAction(s, "delete"), danger: true },
            ]}
          />
        </div>
      </div>
      {s.description && <p className="mt-1 text-xs text-[var(--text-muted)]">{s.description}</p>}
      <pre data-inset="" tabIndex={0} className="mt-3 max-h-48 overflow-auto p-3 font-mono text-xs text-[var(--text-secondary)]">{s.content ?? s.contentPreview ?? ""}</pre>
    </div>
  );
});

type SnippetListProps = {
  osDialect?: SnippetOsDialectValue;
  canManage?: boolean; canRun?: boolean;
  snippets: Snippet[];
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  canReadTemplates?: boolean;
};

function useSnippetList({ snippets: initial, canManage = true, osDialect }: SnippetListProps) {
  const { t } = useI18n();

  const { addToast } = useToast();
  const [items, setItems] = useState(initial);
  const [editing, setEditing] = useState<FullSnippet | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Snippet | null>(null);
  const [creating, setCreating] = useState(false);
  const { state: filters, setField: setFilter } = useUrlQueryState({ q: "", lang: "ALL" });
  const search = filters.q;
  const langFilter = filters.lang;
  // The list carries a 240-character preview only: whole-body matches come
  // from the server, so a word further down a long snippet is found too
  // (and the result no longer depends on whether it was opened before).
  // A failed whole-body search is said: swallowed, the preview-only filter was shown as the full result
  // ("no matches") and a snippet that matched further down was hidden, with no way to try again.
  const bodyQuery = search.trim();
  const bodySearch = useApiResource<Snippet[]>({
    key: canManage && bodyQuery ? JSON.stringify([bodyQuery, osDialect ?? ""]) : null,
    fetcher: async (signal) => {
      const data = await api.get<{ snippets: Snippet[] }>(`/api/snippets?q=${encodeURIComponent(bodyQuery)}${osDialect ? `&osDialect=${osDialect}` : ""}`, { signal });
      return data.snippets ?? [];
    },
    debounceMs: 250,
  });
  const fullTextFailed = bodySearch.error !== null;

  const searchableItems = useMemo(() => {
    if (!bodySearch.data) return items;
    const rows = new Map(items.map(row => [row.id, row]));
    for (const match of bodySearch.data) rows.set(match.id, { ...rows.get(match.id), content: undefined, ...match });
    return [...rows.values()];
  }, [items, bodySearch.data]);
  const languages = useMemo(() => {
    const langs = new Set(searchableItems.map((s) => s.language));
    return ["ALL", ...Array.from(langs).sort()];
  }, [searchableItems]);

  const filtered = useMemo(() => {
    const q = bodyQuery.toLowerCase();
    const serverMatches = new Set(bodySearch.data?.map(row => row.id));
    return searchableItems.filter((s) => {
      if (osDialect && osDialect !== (s.osDialect ?? "ANY")) return false;
      if (langFilter !=="ALL" && s.language !== langFilter) return false;
      const searchableContent = (s.content ?? s.contentPreview ?? "").toLowerCase();
      if (q && !serverMatches?.has(s.id) && !s.title.toLowerCase().includes(q) && !searchableContent.includes(q) && !s.description?.toLowerCase().includes(q) && !s.tags.some((t) => t.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [searchableItems, bodyQuery, langFilter, bodySearch.data, osDialect]);

  // A late detail must not replace a saved body, open a second dialog or overwrite a newer copy.
  const detailRequest = useRef<AbortController | null>(null);
  const writeClipboard = useClipboardWriter();
  useEffect(() => () => detailRequest.current?.abort(), [bodyQuery, langFilter, osDialect, canManage]);

  const handleAction = useCallback(async (snippet: Snippet, action: SnippetAction) => {
    detailRequest.current?.abort();
    if (action === "delete") {
      setPendingDelete(snippet);
      return;
    }
    const controller = new AbortController();
    detailRequest.current = controller;
    const { signal } = controller;
    const failed = () => addToast("error", t(action === "copy" ? "snippetsPage.toast.copyFailed" : "snippetsPage.toast.loadFailed"));
    try {
      const full = snippet.content !== undefined
        ? { ...snippet, content: snippet.content }
        : (await api.get<{ snippet: FullSnippet }>(`/api/snippets?id=${encodeURIComponent(snippet.id)}`, { signal })).snippet;
      if (signal.aborted) return;
      if (!full.content) return failed();
      if (snippet.content === undefined) {
        setItems(rows => rows.map(row => row.id === snippet.id ? { ...row, ...full } : row));
      }
      if (action === "edit") {
        setEditing(full);
        return;
      }
      const copied = await writeClipboard(full.content, () => !signal.aborted);
      if (signal.aborted) return;
      if (copied) addToast("success", t("snippetsPage.toast.copied"));
      else failed();
    } catch {
      if (!signal.aborted) failed();
    }
  }, [t, addToast, writeClipboard]);

  const startCreate = () => {
    detailRequest.current?.abort();
    setCreating(true);
  };

  const invalidateDetails = (id: string) => {
    detailRequest.current?.abort();
    if (!bodyQuery) return;
    // The old matching preview otherwise hides the saved body until the search succeeds again.
    bodySearch.setData(rows => rows?.filter(row => row.id !== id) ?? null);
    void bodySearch.reload();
  };
  const handleDelete = async () => {
    if (!pendingDelete) return;
    await api.delete(`/api/snippets?id=${encodeURIComponent(pendingDelete.id)}`);
    invalidateDetails(pendingDelete.id);
    setItems(rows => rows.filter(row => row.id !== pendingDelete.id));
    setPendingDelete(null);
    addToast("success", t("snippetsPage.toast.deleted"));
  };
  const handleSaved = (updated: FullSnippet) => {
    invalidateDetails(updated.id);
    // A full-text match can fall outside the initial page.
    setItems(rows => rows.some(row => row.id === updated.id)
      ? rows.map(row => row.id === updated.id ? { ...row, ...updated } : row)
      : [updated, ...rows]);
  };

  return {
    t, addToast, items, setItems, editing, setEditing, pendingDelete, setPendingDelete, creating,
    setCreating, setFilter, search, langFilter, bodySearch, fullTextFailed, languages, filtered,
    handleDelete, handleAction, startCreate, handleSaved, canManage,
    osDialect,
  };
}

export function SnippetList(props: SnippetListProps) {
  const { header, canReadTemplates = false, canRun = false } = props;
  const {
    t, addToast, items, setItems, editing, setEditing, pendingDelete, setPendingDelete, creating,
    setCreating, setFilter, search, langFilter, bodySearch, fullTextFailed, languages, filtered,
    handleDelete, handleAction, startCreate, handleSaved, canManage,
    osDialect,
  } = useSnippetList(props);

  return (
    <>
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description}>
          {canReadTemplates ? (
            <ButtonLink href="/templates" size="sm" variant="secondary">
              {t("snippetsPage.openTemplates")}
            </ButtonLink>
          ) : null}
          {canManage && <ActionButton variant="primary" icon={<Plus size={16} aria-hidden />} onClick={startCreate}>
            {t("snippetsPage.new")}
          </ActionButton>}
        </PageHeader>
      ) : null}
      <PageGuide
        title={t("snippetsPage.guide.title")}
        summary={t("snippetsPage.guide.summary")}
        steps={[
          t("snippetsPage.guide.step1"),
          t("snippetsPage.guide.step2"),
        ]}
        links={canReadTemplates ? [{ label: t("snippetsPage.openTemplates"), href: "/templates" }] : undefined}
        className="mb-4"
      />
      <form action="/snippets" className="mb-4">
        {search && <input type="hidden" name="q" value={search} />}
        {langFilter !== "ALL" && <input type="hidden" name="lang" value={langFilter} />}
        <label className="ui-label grid w-fit gap-1">{t("snippetsPage.os.label")}<select name="osDialect" className={UI_INPUT} defaultValue={osDialect ?? ""} onChange={e => e.currentTarget.form?.requestSubmit()}>
          <option value="">{t("snippetsPage.os.all")}</option>
          {(["ANY", "LINUX", "WINDOWS"] as const).map(os => <option key={os} value={os}>{t(`snippetsPage.os.${os}`)}</option>)}
        </select></label>
      </form>
      <StarterShelf osDialect={osDialect} canManage={canManage} canRun={canRun} onSaved={row => setItems(prev => [row, ...prev])} />
      {/* Nothing to search or filter until there is a snippet; the list says how many it shows. */}
      {items.length > 0 ? (
        <Toolbar className="mb-4 flex-col items-stretch gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="snippets-search"
              className="ui-label mb-1 block"
            >
              {t("snippetsPage.search")}
            </label>
            <div className="relative">
              <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                id="snippets-search"
                type="search"
                value={search}
                onChange={(e) => setFilter("q", e.target.value)}
                placeholder={t("snippetsPage.titlePlaceholder")}
                className={`${UI_INPUT} pl-9 pr-4`}
              />
            </div>
          </div>
          <div className="sm:w-44">
            <label htmlFor="snippets-language" className="ui-label mb-1 block">
              {t("snippetsPage.filter.placeholder")}
            </label>
            <select
              id="snippets-language"
              value={langFilter}
              onChange={(e) => setFilter("lang", e.target.value)}
              className={UI_INPUT}
            >
              {languages.map((l) => (
                <option key={l} value={l}>{l ==="ALL" ? t("snippetsPage.filter.allLanguages") : l}</option>
              ))}
            </select>
          </div>
        </Toolbar>
      ) : null}

      {fullTextFailed ? (
        <Notice tone="danger" className="mb-3" action={{ label: t("snippetsPage.searchRetry"), onClick: () => void bodySearch.reload() }}>
          {t("snippetsPage.searchFailed")}
        </Notice>
      ) : null}
      {canManage && <ListPanel
        title={t("snippetsPage.list.title")}
        count={filtered.length}
        empty={
          items.length === 0 ? (
            <EmptyState
              title={t("snippetsPage.empty")}
              action={
                <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={startCreate}>
                  {t("snippetsPage.new")}
                </ActionButton>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState title={fullTextFailed ? t("snippetsPage.searchFailedEmpty") : t("snippetsPage.noMatch")} />
          ) : undefined
        }
        bodyClassName="!divide-y-0 space-y-0 bg-transparent p-2.5"
      >
        <PaginatedList pageSize={20} resetKey={`${search}\u0000${langFilter}`}>
          {filtered.map((s) => (
            <div key={s.id} className="mb-2.5 last:mb-0">
              <SnippetCard canRun={canRun} snippet={s} t={t} onAction={handleAction} />
            </div>
          ))}
        </PaginatedList>
      </ListPanel>}

      {creating && (
        <CreateSnippetModal
          // A snippet made while the list shows one system is for that system.
          defaultOsDialect={osDialect}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setItems((prev) => [created, ...prev]);
            addToast("success", t("snippetsPage.toast.created"));
          }}
        />
      )}

      {editing && (
        <SnippetEditModal
          // One editor per record: its fields and the id it saves to always match.
          key={editing.id}
          snippet={editing}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("snippetsPage.deleteDialog.title")}
        description={pendingDelete ? t("snippetsPage.deleteDialog.body", { title: pendingDelete.title }) : ""}
        cancelLabel={t("snippetsPage.deleteDialog.cancel")}
        confirmLabel={t("snippetsPage.deleteDialog.confirm")}
        busyLabel={t("snippetsPage.deleteDialog.deleting")}
        errorFallback={t("snippetsPage.toast.deleteFailed")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={handleDelete}
      />
    </>
  );
}
