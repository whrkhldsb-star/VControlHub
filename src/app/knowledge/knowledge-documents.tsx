import { useRef, useState, type ReactNode } from "react";

import { ActionButton } from "@/components/action-button";
import { SurfacePanel } from "@/components/page-shell";
import { useToast } from "@/components/toast-provider";
import { Dialog } from "@/components/ui/dialog";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { FormField, Notice } from "@/components/ui-primitives";
import type { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { clearIfUnchanged } from "@/lib/ui/form-draft";
import { baseLabel, type DocumentRow, type KnowledgeLibrary } from "./use-knowledge-library";

/** Text files a document can be read from; anything else is pasted. */
export const KNOWLEDGE_UPLOAD_EXTENSIONS = [".txt", ".md", ".markdown", ".json", ".yaml", ".yml"] as const;
/** The server's limit for one document (characters). */
export const KNOWLEDGE_DOCUMENT_MAX_CHARS = 200_000;

/** A file chosen for upload: whether its name is one of the accepted text types. */
export function isKnowledgeUploadName(name: string): boolean {
  const lower = name.toLowerCase();
  return KNOWLEDGE_UPLOAD_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

type DocumentProps = {
  canManage: boolean;
  library: KnowledgeLibrary;
  actions: ReturnType<typeof useAsyncAction>;
};

export function KnowledgeDocuments({
  canManage,
  library,
  actions,
  notice,
  onError,
  openDocument,
  onDelete,
}: DocumentProps & {
  notice: ReactNode;
  onError: (message: string | null) => void;
  openDocument: (doc: DocumentRow) => Promise<void>;
  onDelete: (doc: DocumentRow) => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { run, busyKey: busy } = actions;
  const { selectedBase, selectedId, documents, hasMoreDocuments, loadMoreDocuments, loadBases, loadDetail } = library;
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const [docTitle, setDocTitle] = useState("");
  const [docContent, setDocContent] = useState("");

  async function ingest() {
    if (!selectedId) return;
    onError(null);
    await run("ingest", async () => {
      const data = await api.post<{ chunkCount: number; duplicate?: boolean; document?: { title?: string } }>("/api/knowledge", {
        action: "ingest",
        knowledgeBaseId: selectedId,
        title: docTitle,
        content: docContent,
        sourceType: "MARKDOWN",
      });
      clearIfUnchanged(setDocTitle, docTitle, "");
      clearIfUnchanged(setDocContent, docContent, "");
      // The same text is already in this base: nothing was added, and the document that holds it is named.
      if (data.duplicate) addToast("info", t("knowledgePage.duplicate", { title: data.document?.title ?? "" }));
      else addToast("success", t("knowledgePage.ingested", { count: data.chunkCount ?? 0 }));
      await loadBases();
      await loadDetail();
    }, { fallback: t("knowledgePage.error"), onError });
  }

  /** Read a chosen text file into the form: its name becomes the title (when none is typed), its text the content. */
  async function readUpload(file: File | undefined) {
    if (!file) return;
    onError(null);
    if (!isKnowledgeUploadName(file.name)) {
      onError(t("knowledgePage.uploadUnsupported", { types: KNOWLEDGE_UPLOAD_EXTENSIONS.join(" ") }));
      return;
    }
    try {
      const text = await file.text();
      if (text.length > KNOWLEDGE_DOCUMENT_MAX_CHARS) {
        onError(t("knowledgePage.uploadTooLarge", { limit: KNOWLEDGE_DOCUMENT_MAX_CHARS }));
        return;
      }
      if (!text.trim() || text.includes("\u0000")) {
        onError(t("knowledgePage.uploadNotText"));
        return;
      }
      setDocContent(text);
      setDocTitle((current) => current.trim() ? current : file.name.replace(/\.[^.]+$/, "").slice(0, 200));
    } catch {
      onError(t("knowledgePage.uploadNotText"));
    }
  }

  return (
    <SurfacePanel
      title={t("knowledgePage.ingestTitle")}
      description={t("knowledgePage.ingestDescription")}
    >
      <div className="space-y-3">
        {notice}
        {/* Which base the document goes into: the one chosen in the list beside this panel. */}
        {selectedBase?.isActive === false ? (
          <Notice tone="warning" compact>{t("knowledgePage.ingestDisabledBase", { name: baseLabel(selectedBase) })}</Notice>
        ) : selectedBase ? (
          <p className="text-xs text-[var(--text-secondary)]">{t("knowledgePage.ingestTarget", { name: baseLabel(selectedBase) })}</p>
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
                  {d.status === "FAILED" ? t("knowledgePage.documentFailed") : getDomainStatusLabel(t, d.status)} · {t("knowledgePage.chunkCount", { count: d.chunkCount })}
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
                  onClick={() => onDelete(d)}>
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
  );
}

type DocumentEditor = { id: string; title: string; content: string; original: { title: string; content: string } | null; loading: boolean; error: string | null };

export function useDocumentEditor({ canManage, library, actions }: DocumentProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { loadDetail, loadBases } = library;
  const { run, busyKey: busy } = actions;
  const [editor, setEditor] = useState<DocumentEditor | null>(null);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty: Boolean(editor?.original && (editor.title !== editor.original.title || editor.content !== editor.original.content)),
    onDiscard: () => setEditor(null),
  });

  async function openDocument(doc: Pick<DocumentRow, "id" | "title">) {
    const pending = { id: doc.id, title: doc.title, content: "", original: null, loading: true, error: null };
    setEditor(pending);
    try {
      const data = await api.post<{ document?: { title?: string; content?: string } }>(
        "/api/knowledge",
        { action: "get_document", documentId: doc.id },
      );
      const title = data.document?.title ?? doc.title;
      const content = data.document?.content;
      if (typeof content !== "string") throw new Error(t("knowledgePage.error"));
      setEditor((current) => current === pending ? { id: doc.id, title, content, original: { title, content }, loading: false, error: null } : current);
    } catch (e) {
      setEditor((current) => current === pending ? { ...current, loading: false, error: getErrorMessage(e, t("knowledgePage.error")) } : current);
    }
  }

  async function saveDocument() {
    if (!editor?.original || !canManage || busy !== null) return;
    const target = editor;
    const original = editor.original;
    await run(`edit-doc-${target.id}`, async () => {
      await api.post("/api/knowledge", {
        action: "update_document",
        documentId: target.id,
        ...(target.title.trim() !== original.title ? { title: target.title } : {}),
        ...(target.content !== original.content ? { content: target.content } : {}),
      });
      setEditor(null);
      addToast("success", t("knowledgePage.documentUpdated"));
      await loadDetail();
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: (message) => setEditor((current) => current ? { ...current, error: message } : current) });
  }

  const editorDialog = editor ? (
    <Dialog
      open
      size="xl"
      onClose={requestDiscard}
      busy={busy === `edit-doc-${editor.id}`}
      title={t(canManage ? "knowledgePage.editDocumentTitle" : "knowledgePage.viewDocumentTitle")}
      closeLabel={t("common.close")}
    >
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void saveDocument(); }}>
        {editor.error ? <Notice tone="danger" compact>{editor.error}</Notice> : null}
        {!editor.loading && !editor.original && <ActionButton type="button" onClick={() => void openDocument(editor)}>{t("common.retry")}</ActionButton>}
        <FormField label={t("knowledgePage.docTitlePlaceholder")} htmlFor="knowledge-doc-edit-title">
          <input id="knowledge-doc-edit-title" className={UI_INPUT} maxLength={200} value={editor.title} readOnly={!canManage || !editor.original || busy !== null}
            onChange={(e) => setEditor((current) => current ? { ...current, title: e.target.value } : current)} />
        </FormField>
        <FormField label={t("knowledgePage.docContentLabel")} htmlFor="knowledge-doc-edit-content">
          <textarea id="knowledge-doc-edit-content" className={`${UI_INPUT} min-h-72 font-mono text-xs`}
            value={editor.loading ? t("knowledgePage.working") : editor.content} readOnly={!canManage || !editor.original || busy !== null}
            onChange={(e) => setEditor((current) => current ? { ...current, content: e.target.value } : current)} />
        </FormField>
        {canManage ? (
          <ActionButton type="submit"
            disabled={!editor.original || busy !== null || !editor.title.trim() || !editor.content.trim() ||
              (editor.title.trim() === editor.original.title && editor.content === editor.original.content)}>
            {busy === `edit-doc-${editor.id}` ? t("knowledgePage.working") : t("common.saveChanges")}
          </ActionButton>
        ) : null}
      </form>
    </Dialog>
  ) : null;

  return { openDocument, editorDialog: <>{editorDialog}{discardDialog}</> };
}
