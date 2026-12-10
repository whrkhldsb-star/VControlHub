"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { SnippetEditModal } from "./snippet-edit-modal";
import { CreateSnippetModal } from "./create-snippet-modal";
import { Pencil, Trash2, Copy, Check, Search, Plus } from "@/components/icons";
import { EmptyState, ListPanel, PageHeader, Toolbar } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { getErrorMessage } from "@/lib/http/error-message";
import { copyText } from "@/lib/ui/clipboard";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { UI_INPUT } from "@/lib/ui/classes";
import { PaginatedList } from "@/components/paginated-list";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { Badge, Notice } from "@/components/ui-primitives";
import { directCommandHref } from "@/lib/ui/deep-links";
import { StarterShelf } from "./starter-shelf";
import type { SnippetOsDialectValue } from "@/lib/snippet/schema";

interface Snippet {
  id: string;
  title: string;
  content?: string;
  contentPreview?: string;
  contentLength?: number;
  language: string;
  osDialect?: SnippetOsDialectValue;
  description: string | null;
  tags: string[];
  isPrivate: boolean;
  /** The server lets this reader change the snippet (its author, or a platform administrator). */
  canEdit?: boolean;
}

type FullSnippet = Snippet & { content: string };

type SnippetCardProps = {
  canRun: boolean;
  snippet: Snippet;
  t: (k: string, vars?: Record<string, string | number>) => string;
  copied: boolean;
  onCopy: (snippet: Snippet) => void;
  onEdit: (snippet: Snippet) => void;
  onDelete: (snippet: Snippet) => void;
};

const SnippetCard = memo(function SnippetCard({ snippet: s, t, copied, onCopy, onEdit, onDelete, canRun }: SnippetCardProps) {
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
          <ActionButton type="button" variant="ghost" onClick={() => onCopy(s)} title={t("snippetsPage.action.copy")} aria-label={t("snippetsPage.action.copy")} icon={copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}>
            {copied ? t("snippetsPage.action.copied") : t("snippetsPage.action.copy")}
          </ActionButton>
          {/* A shared snippet of another author: the server refuses to change it, so nothing offers to. */}
          {s.canEdit === false ? (
            <span className="px-2 text-xs text-[var(--text-muted)]" title={t("snippetsPage.readOnlyHint")}>{t("snippetsPage.readOnly")}</span>
          ) : (
            <>
              <ActionButton type="button" variant="ghost" onClick={() => onEdit(s)} title={t("snippetsPage.action.edit")} aria-label={t("snippetsPage.action.edit")} square>
                <Pencil size={14} />
              </ActionButton>
              <ActionButton type="button" variant="ghost" onClick={() => onDelete(s)} title={t("snippetsPage.action.delete")} aria-label={`${t("snippetsPage.deleteDialog.title")} ${s.title}`} square className="text-[var(--danger)]">
                <Trash2 size={14} />
              </ActionButton>
            </>
          )}
        </div>
      </div>
      {s.description && <p className="mt-1 text-xs text-[var(--text-muted)]">{s.description}</p>}
      {canRun && <ButtonLink variant="secondary" size="sm" href={directCommandHref({ snippetId: s.id })}>{t("snippetsPage.run")}</ButtonLink>}
      <pre data-inset="" tabIndex={0} className="mt-3 max-h-48 overflow-auto p-3 font-mono text-xs text-[var(--text-secondary)]">{s.content ?? s.contentPreview ?? ""}</pre>
    </div>
  );
});

export function SnippetList({ snippets: initial, header, canReadTemplates = false, canManage = true, canRun = false, osDialect }: {
  osDialect?: SnippetOsDialectValue;
  canManage?: boolean; canRun?: boolean;
  snippets: Snippet[];
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  canReadTemplates?: boolean;
}) {
  const { t } = useI18n();

  const { addToast } = useToast();
  const [items, setItems] = useState(initial);
  const [editing, setEditing] = useState<FullSnippet | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Snippet | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { state: filters, setField: setFilter } = useUrlQueryState({ q: "", lang: "ALL" });
  const search = filters.q;
  const langFilter = filters.lang;
  // The list carries a 240-character preview only: whole-body matches come
  // from the server, so a word further down a long snippet is found too
  // (and the result no longer depends on whether it was opened before).
  const [bodyMatches, setBodyMatches] = useState<{ q: string; ids: Set<string> } | null>(null);
  // The query whose whole-body search failed. Swallowed, the preview-only
  // filter was shown as the full result ("no matches") and a snippet that
  // matched further down was hidden, with no way to try again.
  const [searchFailedFor, setSearchFailedFor] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  useEffect(() => {
    const q = search.trim();
    if (!canManage || !q) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      csrfFetch<{ snippets: Snippet[] }>(`/api/snippets?q=${encodeURIComponent(q)}${osDialect ? `&osDialect=${osDialect}` : ""}`)
        .then((data) => {
          if (cancelled) return;
          setBodyMatches({ q, ids: new Set((data.snippets ?? []).map((row) => row.id)) });
          setSearchFailedFor(null);
        })
        .catch(() => {
          if (!cancelled) setSearchFailedFor(q);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, searchAttempt, canManage, osDialect]);
  const fullTextFailed = Boolean(search.trim()) && searchFailedFor === search.trim();

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const languages = useMemo(() => {
    const langs = new Set(items.map((s) => s.language));
    return ["ALL", ...Array.from(langs).sort()];
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const serverMatches = bodyMatches && bodyMatches.q === search.trim() ? bodyMatches.ids : null;
    return items.filter((s) => {
      if (osDialect && osDialect !== (s.osDialect ?? "ANY")) return false;
      if (langFilter !=="ALL" && s.language !== langFilter) return false;
      const searchableContent = (s.content ?? s.contentPreview ?? "").toLowerCase();
      if (q && !serverMatches?.has(s.id) && !s.title.toLowerCase().includes(q) && !searchableContent.includes(q) && !s.description?.toLowerCase().includes(q) && !s.tags.some((t) => t.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [items, search, langFilter, bodyMatches, osDialect]);

  const handleDelete = async () => {
    if (!pendingDelete) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await csrfFetch(`/api/snippets?id=${encodeURIComponent(pendingDelete.id)}`, { method:"DELETE" });
      setItems((prev) => prev.filter((s) => s.id !== pendingDelete.id));
      setPendingDelete(null);
      addToast("success", t("snippetsPage.toast.deleted"));
    } catch (error) {
      setDeleteError(getErrorMessage(error, t("snippetsPage.toast.deleteFailed")));
    } finally {
      setDeleteBusy(false);
    }
  };

  const fetchFullSnippet = useCallback(async (snippet: Snippet): Promise<FullSnippet> => {
    if (snippet.content !== undefined) return snippet as FullSnippet;
    const data = await csrfFetch<{ snippet: FullSnippet }>(`/api/snippets?id=${encodeURIComponent(snippet.id)}`);
    setItems((prev) => prev.map((s) => (s.id === snippet.id ? { ...s, ...data.snippet } : s)));
    return { ...snippet, ...data.snippet };
  }, []);

  const handleCopy = useCallback(async (snippet: Snippet) => {
    try {
      const full = await fetchFullSnippet(snippet);
      if (!(await copyText(full.content ?? ""))) throw new Error("copy");
      setCopiedId(full.id);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedId(null);
      }, 2000);
    } catch {
      // The snippet could not be read or copied: say so.
      addToast("error", t("snippetsPage.toast.copyFailed"));
    }
  }, [fetchFullSnippet, t, addToast]);

  // Only the latest "edit" click may open the editor: an earlier one whose
  // details arrive late used to swap the open editor's record underneath it,
  // and B's content was saved into A.
  const editRequestRef = useRef(0);
  const handleEdit = useCallback((snippet: Snippet) => {
    const request = ++editRequestRef.current;
    void fetchFullSnippet(snippet)
      .then((full) => {
        if (request !== editRequestRef.current) return;
        if (!full.content) {
          addToast("error", t("snippetsPage.toast.loadFailed"));
          return;
        }
        setEditing(full);
      })
      .catch(() => addToast("error", t("snippetsPage.toast.loadFailed")));
  }, [fetchFullSnippet, addToast, t]);
  const handleDeleteClick = useCallback((snippet: Snippet) => { setPendingDelete(snippet); setDeleteError(null); }, []);

  // Merged: what the list knew of the row (whether it may be changed) stays unless the answer says otherwise.
  const handleSaved = (updated: Snippet) => {
    setItems((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
  };

  return (
    <>
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description}>
          {canReadTemplates ? (
            <ButtonLink href="/templates" size="sm" variant="secondary">
              {t("snippetsPage.openTemplates")}
            </ButtonLink>
          ) : null}
          {canManage && <ActionButton variant="primary" icon={<Plus size={16} aria-hidden />} onClick={() => setCreating(true)}>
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
        <Notice tone="danger" className="mb-3" action={{ label: t("snippetsPage.searchRetry"), onClick: () => setSearchAttempt((n) => n + 1) }}>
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
                <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={() => setCreating(true)}>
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
              <SnippetCard canRun={canRun} snippet={s} t={t} copied={copiedId === s.id} onCopy={handleCopy} onEdit={handleEdit} onDelete={handleDeleteClick} />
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
          onClose={() => { editRequestRef.current += 1; setEditing(null); }}
          onSaved={handleSaved}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("snippetsPage.deleteDialog.title")}
        description={pendingDelete ? t("snippetsPage.deleteDialog.body", { title: pendingDelete.title }) : ""}
        cancelLabel={t("snippetsPage.deleteDialog.cancel")}
        confirmLabel={deleteBusy ? t("snippetsPage.deleteDialog.deleting") : t("snippetsPage.deleteDialog.confirm")}
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => { setPendingDelete(null); setDeleteError(null); }}
        onConfirm={handleDelete}
      />
    </>
  );
}
