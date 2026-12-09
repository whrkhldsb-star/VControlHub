"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { UI_INPUT } from "@/lib/ui/classes";
import { PageShell, PageHeader, SurfacePanel, EmptyState } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Badge, FormField, Notice } from "@/components/ui-primitives";
import { Dialog } from "@/components/ui/dialog";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

type KnowledgeBase = {
  id: string;
  name: string;
  description: string | null;
  documentCount: number;
  chunkCount: number;
  updatedAt: string;
  /** A disabled base keeps its documents and answers no search or chat question. */
  isActive?: boolean;
};

/** Text files a document can be read from; anything else is pasted. */
export const KNOWLEDGE_UPLOAD_EXTENSIONS = [".txt", ".md", ".markdown", ".json", ".yaml", ".yml"] as const;
/** The server's limit for one document (characters). */
export const KNOWLEDGE_DOCUMENT_MAX_CHARS = 200_000;

/** A file chosen for upload: whether its name is one of the accepted text types. */
export function isKnowledgeUploadName(name: string): boolean {
  const lower = name.toLowerCase();
  return KNOWLEDGE_UPLOAD_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

type DocumentRow = {
  id: string;
  title: string;
  sourceType: string;
  status: string;
  chunkCount: number;
  updatedAt: string;
  errorMessage?: string | null;
};

type Hit = {
  knowledgeBaseName: string;
  documentTitle: string;
  chunkIndex: number;
  score: number;
  content: string;
};

type CustomerOption = { id: string; name: string };
type DocumentEditor = { id: string; title: string; content: string; original: { title: string; content: string }; loading: boolean; error: string | null };

export function KnowledgeClient({
  canManage,
  needsCustomer = false,
  customers = [],
}: {
  canManage: boolean;
  /** No customer is selected (an account working across all customers): a new base needs one chosen. */
  needsCustomer?: boolean;
  customers?: CustomerOption[];
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [customerId, setCustomerId] = useState("");
  const [baseEdit, setBaseEdit] = useState<{ id: string; name: string; description: string } | null>(null);
  const [editor, setEditor] = useState<DocumentEditor | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  // The base shown now: a list loaded for another one (after an ingest or a
  // "load more" that answered once the user had switched) must not land here.
  const shownBaseRef = useRef(selectedId);
  useEffect(() => {
    shownBaseRef.current = selectedId;
  }, [selectedId]);
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [hasMoreDocuments, setHasMoreDocuments] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [docTitle, setDocTitle] = useState("");
  const [docContent, setDocContent] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  // The query and base the hits on screen answer; null before the first search or after switching bases.
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const searchGenRef = useRef(0);
  const [basePendingDelete, setBasePendingDelete] =
    useState<KnowledgeBase | null>(null);
  const [documentPendingDelete, setDocumentPendingDelete] = useState<DocumentRow | null>(null);
  const { run, busyKey: busy, error, setError } = useAsyncAction();
  // A refused create, ingest or search is said in its own panel, where it was asked for (it was at the foot of the
  // page). Loading failures stay in the page's notice under the header.
  const [panelError, setPanelError] = useState<{ at: "bases" | "ingest" | "search"; message: string } | null>(null);
  const failIn = (at: "bases" | "ingest" | "search") => (message: string) => setPanelError({ at, message });
  const panelNotice = (at: "bases" | "ingest" | "search") =>
    panelError?.at === at ? (
      <Notice tone="danger" compact onDismiss={() => setPanelError(null)} dismissLabel={t("common.close")}>{panelError.message}</Notice>
    ) : null;
  const selectedBase = bases.find((base) => base.id === selectedId) ?? null;
  /** A failed deletion, shown in its confirmation dialog: the page's own notice is behind it. */
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const loadBases = useCallback(async (preferredId?: string) => {
    const data = await csrfFetch<{ knowledgeBases: KnowledgeBase[] }>("/api/knowledge");
    const nextBases = data.knowledgeBases ?? [];
    setBases(nextBases);
    setSelectedId((current) => {
      if (preferredId && nextBases.some((base) => base.id === preferredId)) {
        return preferredId;
      }
      return current && nextBases.some((base) => base.id === current)
        ? current
        : (nextBases[0]?.id ?? "");
    });
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDocuments([]);
      setHasMoreDocuments(false);
      return;
    }
    const data = await csrfFetch<{
      knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
    }>(`/api/knowledge/${encodeURIComponent(id)}`);
    if (shownBaseRef.current !== id) return;
    setDocuments(data.knowledgeBase?.documents ?? []);
    setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
  }, []);

  const loadMoreDocuments = useCallback(async () => {
    if (!selectedId) return;
    try {
      const data = await csrfFetch<{
        knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
      }>(`/api/knowledge/${encodeURIComponent(selectedId)}?offset=${documents.length}`);
      if (shownBaseRef.current !== selectedId) return;
      const next = data.knowledgeBase?.documents ?? [];
      setDocuments((current) => [...current, ...next.filter((doc) => !current.some((existing) => existing.id === doc.id))]);
      setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
    } catch (e) {
      setError(getErrorMessage(e, t("knowledgePage.error")));
    }
  }, [documents.length, selectedId, setError, t]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await csrfFetch<{ knowledgeBases: KnowledgeBase[] }>("/api/knowledge");
        if (cancelled) return;
        setBases(data.knowledgeBases ?? []);
        if (data.knowledgeBases?.[0]) {
          setSelectedId((prev) => prev || data.knowledgeBases[0]!.id);
        }
      } catch (e) {
        if (!cancelled) setError(getErrorMessage(e, t("knowledgePage.error")));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bootstrap once
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await csrfFetch<{
          knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
        }>(`/api/knowledge/${encodeURIComponent(selectedId)}`);
        if (!cancelled) {
          setDocuments(data.knowledgeBase?.documents ?? []);
          setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
        }
      } catch (e) {
        if (!cancelled) setError(getErrorMessage(e, t("knowledgePage.error")));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, setError, t]);

  async function createBase() {
    setPanelError(null);
    await run("create", async () => {
      const created = await csrfFetch<{ knowledgeBase?: { id?: string } }>("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_base",
          name,
          description: description || undefined,
          ...(needsCustomer && customerId ? { teamId: customerId } : {}),
        }),
      });
      clearIfUnchanged(setName, name, "");
      clearIfUnchanged(setDescription, description, "");
      const createdId = created?.knowledgeBase?.id;
      if (createdId && createdId !== selectedId) {
        searchGenRef.current += 1;
        setDocuments([]);
        setHasMoreDocuments(false);
        setHits([]);
        setSearchedQuery(null);
      }
      addToast("success", t("knowledgePage.created"));
      await loadBases(createdId);
    }, { fallback: t("knowledgePage.error"), onError: failIn("bases") });
  }

  async function ingest() {
    if (!selectedId) return;
    setPanelError(null);
    await run("ingest", async () => {
      const data = await csrfFetch<{ chunkCount: number; duplicate?: boolean; document?: { title?: string } }>("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ingest",
          knowledgeBaseId: selectedId,
          title: docTitle,
          content: docContent,
          sourceType: "MARKDOWN",
        }),
      });
      clearIfUnchanged(setDocTitle, docTitle, "");
      clearIfUnchanged(setDocContent, docContent, "");
      // The same text is already in this base: nothing was added, and the document that holds it is named.
      if (data.duplicate) addToast("info", t("knowledgePage.duplicate", { title: data.document?.title ?? "" }));
      else addToast("success", t("knowledgePage.ingested", { count: data.chunkCount ?? 0 }));
      await loadBases();
      await loadDetail(selectedId);
    }, { fallback: t("knowledgePage.error"), onError: failIn("ingest") });
  }

  /** Read a chosen text file into the form: its name becomes the title (when none is typed), its text the content. */
  async function readUpload(file: File | undefined) {
    if (!file) return;
    setPanelError(null);
    if (!isKnowledgeUploadName(file.name)) {
      failIn("ingest")(t("knowledgePage.uploadUnsupported", { types: KNOWLEDGE_UPLOAD_EXTENSIONS.join(" ") }));
      return;
    }
    try {
      const text = await file.text();
      if (text.length > KNOWLEDGE_DOCUMENT_MAX_CHARS) {
        failIn("ingest")(t("knowledgePage.uploadTooLarge", { limit: KNOWLEDGE_DOCUMENT_MAX_CHARS }));
        return;
      }
      if (!text.trim() || text.includes("\u0000")) {
        failIn("ingest")(t("knowledgePage.uploadNotText"));
        return;
      }
      setDocContent(text);
      setDocTitle((current) => current.trim() ? current : file.name.replace(/\.[^.]+$/, "").slice(0, 200));
    } catch {
      failIn("ingest")(t("knowledgePage.uploadNotText"));
    }
  }

  async function saveBase() {
    if (!baseEdit) return;
    const target = baseEdit;
    setPanelError(null);
    await run(`edit-base-${target.id}`, async () => {
      await csrfFetch("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update_base", knowledgeBaseId: target.id, name: target.name, description: target.description.trim() || null }),
      });
      setBaseEdit(null);
      addToast("success", t("knowledgePage.baseUpdated"));
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: failIn("bases") });
  }

  async function toggleBase(base: KnowledgeBase) {
    setPanelError(null);
    const enable = base.isActive === false;
    await run(`toggle-base-${base.id}`, async () => {
      await csrfFetch("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update_base", knowledgeBaseId: base.id, isActive: enable }),
      });
      addToast("success", t(enable ? "knowledgePage.baseEnabled" : "knowledgePage.baseDisabled"));
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: failIn("bases") });
  }

  async function openDocument(doc: DocumentRow) {
    setEditor({ id: doc.id, title: doc.title, content: "", original: { title: doc.title, content: "" }, loading: true, error: null });
    try {
      const data = await csrfFetch<{ document?: { title?: string; content?: string } }>("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_document", documentId: doc.id }),
      });
      const title = data.document?.title ?? doc.title;
      const content = data.document?.content ?? "";
      setEditor((current) => current?.id === doc.id ? { id: doc.id, title, content, original: { title, content }, loading: false, error: null } : current);
    } catch (e) {
      setEditor((current) => current?.id === doc.id ? { ...current, loading: false, error: getErrorMessage(e, t("knowledgePage.error")) } : current);
    }
  }

  async function saveDocument() {
    if (!editor || !canManage) return;
    const target = editor;
    await run(`edit-doc-${target.id}`, async () => {
      await csrfFetch("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_document",
          documentId: target.id,
          ...(target.title.trim() !== target.original.title ? { title: target.title } : {}),
          ...(target.content !== target.original.content ? { content: target.content } : {}),
        }),
      });
      setEditor(null);
      addToast("success", t("knowledgePage.documentUpdated"));
      await loadDetail(selectedId);
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: (message) => setEditor((current) => current ? { ...current, error: message } : current) });
  }

  async function search() {
    setPanelError(null);
    const searchGen = ++searchGenRef.current;
    const targetBaseId = selectedId;
    const trimmedQuery = query.trim();
    await run("search", async () => {
      const data = await csrfFetch<{ hits: Hit[] }>("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "search",
          query,
          knowledgeBaseId: targetBaseId || undefined,
          limit: 5,
        }),
      });
      if (searchGen !== searchGenRef.current || shownBaseRef.current !== targetBaseId) return;
      setHits(data.hits ?? []);
      setSearchedQuery(trimmedQuery);
    }, { fallback: t("knowledgePage.error"), onError: failIn("search") });
  }

  async function removeDoc(documentId: string) {
    if (!canManage) return;
    setDeleteError(null);
    await run(`del-${documentId}`, async () => {
      await csrfFetch(`/api/knowledge?documentId=${encodeURIComponent(documentId)}`, {
        method: "DELETE",
      });
      await loadDetail(selectedId);
      await loadBases();
      setDocumentPendingDelete(null);
      addToast("success", t("knowledgePage.documentDeleted"));
    }, { fallback: t("knowledgePage.error"), onError: setDeleteError });
  }

  async function removeBase() {
    if (!canManage || !basePendingDelete) return;
    const target = basePendingDelete;
    setDeleteError(null);
    await run(`del-base-${target.id}`, async () => {
      await csrfFetch(`/api/knowledge?id=${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      setBasePendingDelete(null);
      // Only the open base's documents go: deleting another one emptied the
      // list on screen, and nothing loaded it again.
      if (target.id === selectedId) setDocuments([]);
      setHits((current) =>
        current.filter((hit) => hit.knowledgeBaseName !== target.name),
      );
      await loadBases();
      addToast("success", t("knowledgePage.baseDeleted"));
    }, { fallback: t("knowledgePage.error"), onError: setDeleteError });
  }

  return (
    <PageShell>
      <PageHeader
        eyebrow={t("knowledgePage.eyebrow")}
        title={t("knowledgePage.title")}
        description={t("knowledgePage.description")}
      >
        <ButtonLink href="/ai" size="sm" variant="secondary">
          {t("knowledgePage.openAi")}
        </ButtonLink>
      </PageHeader>
      <PageGuide
        title={t("knowledgePage.guide.title")}
        summary={t("knowledgePage.guide.summary")}
        steps={[
          t("knowledgePage.guide.step1"),
          t("knowledgePage.guide.step2"),
          t("knowledgePage.guide.step3"),
        ]}
        className="mb-5"
      />
      {/* Loading the bases or a base's documents failed: said at the top, above what could not be shown. */}
      {error && <Notice tone="danger" compact className="mb-5" onDismiss={() => setError(null)} dismissLabel={t("common.close")}>{error}</Notice>}

      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <SurfacePanel
          title={t("knowledgePage.basesTitle")}
          description={t("knowledgePage.basesDescription")}
        >
          <div className="space-y-3">
            {panelNotice("bases")}
            {canManage && needsCustomer && (
              // No customer selected: say whose base this will be, instead of failing when it is created.
              customers.length > 0 ? (
                <FormField label={t("knowledgePage.customerLabel")} htmlFor="knowledge-base-customer" hint={t("knowledgePage.customerHint")}>
                  <select id="knowledge-base-customer" data-input className={UI_INPUT} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                    <option value="">{t("knowledgePage.customerPlaceholder")}</option>
                    {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
                  </select>
                </FormField>
              ) : (
                <Notice tone="info" compact>{t("knowledgePage.customerRequired")}</Notice>
              )
            )}
            {canManage && (
              <div className="grid gap-3">
                <FormField label={t("knowledgePage.namePlaceholder")} htmlFor="knowledge-base-name">
                  <input
                    id="knowledge-base-name"
                    className={UI_INPUT}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </FormField>
                <FormField label={t("knowledgePage.descPlaceholder")} htmlFor="knowledge-base-description">
                  <input
                    id="knowledge-base-description"
                    className={UI_INPUT}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </FormField>
                <ActionButton variant="outline" className="w-fit"
                  disabled={!name.trim() || busy !== null || (needsCustomer && !customerId)}
                  onClick={() => void createBase()}>
                  {busy === "create" ? t("knowledgePage.working") : t("knowledgePage.create")}
                </ActionButton>
              </div>
            )}
            {bases.length === 0 ? (
              <EmptyState text={t(canManage ? "knowledgePage.emptyBases" : "knowledgePage.emptyBasesReadOnly")} />
            ) : (
              <ul className="space-y-2">
                {bases.map((b) => (
                  <li key={b.id} className="flex items-stretch gap-2">
                    <button
                      type="button"
                      data-tile=""
                      aria-pressed={selectedId === b.id}
                      onClick={() => {
                        if (b.id !== selectedId) {
                          // The other base's documents and search hits are not this one's: clear them until its own arrive.
                          searchGenRef.current += 1;
                          setDocuments([]);
                          setHasMoreDocuments(false);
                          setHits([]);
                          setSearchedQuery(null);
                        }
                        setSelectedId(b.id);
                      }}
                      className="min-w-0 flex-1 px-3 py-2 text-left text-xs text-[var(--text-secondary)]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                        <span>{b.name}</span>
                        {b.isActive === false ? <Badge tone="warning">{t("knowledgePage.disabledBadge")}</Badge> : null}
                      </div>
                      {b.description ? <div className="mt-0.5 text-xs opacity-80">{b.description}</div> : null}
                      <div className="mt-0.5 text-xs opacity-80">
                        {t("knowledgePage.baseMeta", { docs: b.documentCount, chunks: b.chunkCount })}
                      </div>
                    </button>
                    {canManage && (
                      <ActionButton
                        variant="outline"
                        aria-label={t("knowledgePage.editBaseAria", { name: b.name })}
                        disabled={busy !== null}
                        onClick={() => setBaseEdit({ id: b.id, name: b.name, description: b.description ?? "" })}>
                        {t("knowledgePage.edit")}
                      </ActionButton>
                    )}
                    {canManage && (
                      <ActionButton
                        variant={b.isActive === false ? "success" : "warning"}
                        aria-label={t(b.isActive === false ? "knowledgePage.enableBaseAria" : "knowledgePage.disableBaseAria", { name: b.name })}
                        disabled={busy !== null}
                        onClick={() => void toggleBase(b)}>
                        {t(b.isActive === false ? "knowledgePage.enable" : "knowledgePage.disable")}
                      </ActionButton>
                    )}
                    {canManage && (
                      <ActionButton
                        variant="danger"
                        aria-label={t("knowledgePage.deleteBaseAria", { name: b.name })}
                        disabled={busy !== null}
                        onClick={() => {
                          setDeleteError(null);
                          setBasePendingDelete(b);
                        }}>
                        {t("knowledgePage.delete")}
                      </ActionButton>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SurfacePanel>

        <SurfacePanel
          title={t("knowledgePage.ingestTitle")}
          description={t("knowledgePage.ingestDescription")}
        >
          <div className="space-y-3">
            {panelNotice("ingest")}
            {/* Which base the document goes into: the one chosen in the list beside this panel. */}
            {selectedBase?.isActive === false ? (
              <Notice tone="warning" compact>{t("knowledgePage.ingestDisabledBase", { name: selectedBase.name })}</Notice>
            ) : selectedBase ? (
              <p className="text-xs text-[var(--text-secondary)]">{t("knowledgePage.ingestTarget", { name: selectedBase.name })}</p>
            ) : canManage ? (
              <Notice tone="info" compact>{t("knowledgePage.ingestNeedsBase")}</Notice>
            ) : null}
            {canManage && (
              <>
                <FormField label={t("knowledgePage.docTitlePlaceholder")} htmlFor="knowledge-doc-title">
                  <input
                    id="knowledge-doc-title"
                    className={UI_INPUT}
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    disabled={!selectedId}
                  />
                </FormField>
                <FormField label={t("knowledgePage.docContentLabel")} htmlFor="knowledge-doc-content">
                  <textarea
                    id="knowledge-doc-content"
                    className={`${UI_INPUT} min-h-40 font-mono text-xs`}
                    value={docContent}
                    onChange={(e) => setDocContent(e.target.value)}
                    placeholder={t("knowledgePage.docContentPlaceholder")}
                    disabled={!selectedId}
                  />
                </FormField>
                <div className="flex flex-wrap items-center gap-2">
                  <ActionButton variant="success" className="w-fit"
                    disabled={!selectedId || selectedBase?.isActive === false || !docTitle.trim() || !docContent.trim() || busy !== null}
                    onClick={() => void ingest()}>
                    {busy === "ingest" ? t("knowledgePage.working") : t("knowledgePage.ingest")}
                  </ActionButton>
                  {/* A text file instead of pasting: read in the browser into the two fields above. */}
                  <input
                    ref={uploadRef}
                    type="file"
                    data-knowledge-upload=""
                    className="sr-only"
                    tabIndex={-1}
                    aria-label={t("knowledgePage.upload")}
                    accept={KNOWLEDGE_UPLOAD_EXTENSIONS.join(",")}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      void readUpload(file);
                    }}
                  />
                  <ActionButton variant="outline" className="w-fit" disabled={!selectedId || busy !== null} onClick={() => uploadRef.current?.click()}>
                    {t("knowledgePage.upload")}
                  </ActionButton>
                  <span className="text-xs text-[var(--text-muted)]">{t("knowledgePage.uploadHint", { types: KNOWLEDGE_UPLOAD_EXTENSIONS.join(" ") })}</span>
                </div>
              </>
            )}
            <div className="max-h-48 space-y-2 overflow-auto">
              {documents.map((d) => (
                <div
                  key={d.id}
                  data-inset
                  className="flex items-start justify-between gap-2 px-2 py-1.5 text-xs"
                >
                  <div>
                    <div className="font-medium text-[var(--text-primary)]">{d.title}</div>
                    <div className="text-[var(--text-muted)]">
                      {getDomainStatusLabel(t, d.status)} · {t("knowledgePage.chunkCount", { count: d.chunkCount })}
                    </div>
                  </div>
                  <ActionButton size="sm" variant="outline"
                    aria-label={t(canManage ? "knowledgePage.editDocumentAria" : "knowledgePage.viewDocumentAria", { name: d.title })}
                    disabled={busy !== null}
                    onClick={() => void openDocument(d)}>
                    {t(canManage ? "knowledgePage.edit" : "knowledgePage.view")}
                  </ActionButton>
                  {canManage && (
                    <ActionButton size="sm" variant="danger" 
                      disabled={busy !== null}
                      onClick={() => {
                        setDeleteError(null);
                        setDocumentPendingDelete(d);
                      }}>
                      {t("knowledgePage.delete")}
                    </ActionButton>
                  )}
                </div>
              ))}
              {hasMoreDocuments && (
                <ActionButton size="sm" variant="outline" onClick={() => void loadMoreDocuments()}>
                  {t("knowledgePage.loadMoreDocuments")}
                </ActionButton>
              )}
            </div>
          </div>
        </SurfacePanel>
      </div>

      <SurfacePanel title={t("knowledgePage.searchTitle")} description={t("knowledgePage.searchDescription")}>
        {panelNotice("search")}
        <form
          role="search"
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (query.trim() && busy === null) void search();
          }}
        >
          <FormField label={t("knowledgePage.queryLabel")} htmlFor="knowledge-query" className="min-w-[12rem] flex-1">
            <input
              id="knowledge-query"
              type="search"
              className={UI_INPUT}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("knowledgePage.queryPlaceholder")}
            />
          </FormField>
          <ActionButton type="submit" variant="outline" disabled={!query.trim() || busy !== null}>
            {busy === "search" ? t("knowledgePage.working") : t("knowledgePage.search")}
          </ActionButton>
        </form>
        {/* The dry run searches the base chosen above, or every base the account can see when none is. */}
        <p className="mt-2 text-xs text-[var(--text-muted)]">
          {selectedBase ? t("knowledgePage.searchScope", { name: selectedBase.name }) : t("knowledgePage.searchScopeAll")}
        </p>
        {searchedQuery !== null ? (
          <p className="mt-3 text-xs text-[var(--text-muted)]" role="status">
            {hits.length > 0 ? t("knowledgePage.searchOk", { count: hits.length }) : t("knowledgePage.noHits")}
          </p>
        ) : null}
        <div className="mt-3 space-y-3">
          {hits.map((hit, idx) => (
            <article
              key={`${hit.documentTitle}-${hit.chunkIndex}-${idx}`}
              data-inset className="p-3 text-xs"
            >
              <div className="font-semibold text-[var(--text-primary)]">
                [{idx + 1}] {hit.knowledgeBaseName} / {hit.documentTitle}#{hit.chunkIndex}
                <span className="ml-2 text-xs font-normal text-[var(--text-muted)]">
                  {t("knowledgePage.hitScore", { score: hit.score })}
                </span>
              </div>
              <pre className="mt-2 whitespace-pre-wrap font-sans text-[var(--text-secondary)]">
                {hit.content}
              </pre>
            </article>
          ))}
        </div>
      </SurfacePanel>
      <p className="mt-4 text-xs text-[var(--text-muted)]">{t("knowledgePage.aiHint")}</p>
      {baseEdit ? (
        <Dialog
          open
          size="md"
          onClose={() => setBaseEdit(null)}
          busy={busy === `edit-base-${baseEdit.id}`}
          title={t("knowledgePage.editBaseTitle")}
          closeLabel={t("common.close")}
        >
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void saveBase(); }}>
            <FormField label={t("knowledgePage.namePlaceholder")} htmlFor="knowledge-base-edit-name">
              <input id="knowledge-base-edit-name" className={UI_INPUT} maxLength={120} value={baseEdit.name}
                onChange={(e) => setBaseEdit((current) => current ? { ...current, name: e.target.value } : current)} />
            </FormField>
            <FormField label={t("knowledgePage.descPlaceholder")} htmlFor="knowledge-base-edit-description">
              <input id="knowledge-base-edit-description" className={UI_INPUT} maxLength={500} value={baseEdit.description}
                onChange={(e) => setBaseEdit((current) => current ? { ...current, description: e.target.value } : current)} />
            </FormField>
            <ActionButton type="submit" disabled={!baseEdit.name.trim() || busy !== null}>
              {busy === `edit-base-${baseEdit.id}` ? t("knowledgePage.working") : t("common.saveChanges")}
            </ActionButton>
          </form>
        </Dialog>
      ) : null}
      {editor ? (
        <Dialog
          open
          size="xl"
          onClose={() => setEditor(null)}
          busy={busy === `edit-doc-${editor.id}`}
          title={t(canManage ? "knowledgePage.editDocumentTitle" : "knowledgePage.viewDocumentTitle")}
          closeLabel={t("common.close")}
        >
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void saveDocument(); }}>
            {editor.error ? <Notice tone="danger" compact>{editor.error}</Notice> : null}
            <FormField label={t("knowledgePage.docTitlePlaceholder")} htmlFor="knowledge-doc-edit-title">
              <input id="knowledge-doc-edit-title" className={UI_INPUT} maxLength={200} value={editor.title} readOnly={!canManage}
                onChange={(e) => setEditor((current) => current ? { ...current, title: e.target.value } : current)} />
            </FormField>
            <FormField label={t("knowledgePage.docContentLabel")} htmlFor="knowledge-doc-edit-content">
              <textarea id="knowledge-doc-edit-content" className={`${UI_INPUT} min-h-72 font-mono text-xs`}
                value={editor.loading ? t("knowledgePage.working") : editor.content} readOnly={!canManage || editor.loading}
                onChange={(e) => setEditor((current) => current ? { ...current, content: e.target.value } : current)} />
            </FormField>
            {canManage ? (
              <ActionButton type="submit"
                disabled={editor.loading || busy !== null || !editor.title.trim() || !editor.content.trim() ||
                  (editor.title.trim() === editor.original.title && editor.content === editor.original.content)}>
                {busy === `edit-doc-${editor.id}` ? t("knowledgePage.working") : t("common.saveChanges")}
              </ActionButton>
            ) : null}
          </form>
        </Dialog>
      ) : null}
      <ConfirmDialog
        open={documentPendingDelete !== null}
        title={t("knowledgePage.deleteDocumentTitle")}
        description={t("knowledgePage.deleteDocumentConfirm", { name: documentPendingDelete?.title ?? "" })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.confirmDelete")}
        error={deleteError ?? undefined}
        onCancel={() => setDocumentPendingDelete(null)}
        onConfirm={() => documentPendingDelete && void removeDoc(documentPendingDelete.id)}
        busy={Boolean(documentPendingDelete && busy === `del-${documentPendingDelete.id}`)}
        closeOnBackdrop={false}
      />
      <ConfirmDialog
        open={basePendingDelete !== null}
        title={t("knowledgePage.deleteBaseTitle")}
        description={t("knowledgePage.deleteBaseConfirm", {
          name: basePendingDelete?.name ?? "",
        })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.confirmDelete")}
        error={deleteError ?? undefined}
        onCancel={() => setBasePendingDelete(null)}
        onConfirm={() => void removeBase()}
        busy={Boolean(basePendingDelete && busy === `del-base-${basePendingDelete.id}`)}
        closeOnBackdrop={false}
      />
    </PageShell>
  );
}
