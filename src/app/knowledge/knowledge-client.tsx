"use client";

import { useState } from "react";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { UI_INPUT } from "@/lib/ui/classes";
import { PageShell, PageHeader, SurfacePanel, EmptyState } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Badge, FormField, Notice } from "@/components/ui-primitives";
import { Dialog } from "@/components/ui/dialog";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { clearIfUnchanged } from "@/lib/ui/form-draft";
import { KnowledgeDocuments, useDocumentEditor } from "./knowledge-documents";
import { KnowledgeSearchPanel } from "./knowledge-search-panel";
import { baseLabel, useKnowledgeLibrary, type DocumentRow, type KnowledgeBase } from "./use-knowledge-library";

export { KNOWLEDGE_UPLOAD_EXTENSIONS, KNOWLEDGE_DOCUMENT_MAX_CHARS, isKnowledgeUploadName } from "./knowledge-documents";

type CustomerOption = { id: string; name: string };

type KnowledgeClientProps = {
  canManage: boolean;
  /** No customer is selected (an account working across all customers): a new base needs one chosen. */
  needsCustomer?: boolean;
  customers?: CustomerOption[];
};

function useKnowledgeWorkspace({ canManage, needsCustomer = false }: KnowledgeClientProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [customerId, setCustomerId] = useState("");
  const [baseEdit, setBaseEdit] = useState<{ id: string; name: string; description: string } | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [basePendingDelete, setBasePendingDelete] =
    useState<KnowledgeBase | null>(null);
  const [documentPendingDelete, setDocumentPendingDelete] = useState<DocumentRow | null>(null);
  const actions = useAsyncAction();
  const { run, busyKey: busy, error, setError } = actions;
  const library = useKnowledgeLibrary(actions);
  const { bases, selectedId, selectBase, loadBases, loadDetail, clearBaseContent, clearDeletedBase } = library;
  const { openDocument, editorDialog } = useDocumentEditor({ canManage, library, actions });

  // A refused create, ingest or search is said in its own panel, where it was asked for (it was at the foot of the
  // page). Loading failures stay in the page's notice under the header.
  const [panelError, setPanelError] = useState<{ at: "bases" | "ingest" | "search"; message: string } | null>(null);
  const panelErrorHandler = (at: "bases" | "ingest" | "search") => (message: string | null) =>
    setPanelError(message === null ? null : { at, message });
  const panelNotice = (at: "bases" | "ingest" | "search") =>
    panelError?.at === at ? (
      <Notice tone="danger" compact onDismiss={() => setPanelError(null)} dismissLabel={t("common.close")}>{panelError.message}</Notice>
    ) : null;
  /** A failed deletion, shown in its confirmation dialog: the page's own notice is behind it. */
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function createBase() {
    setPanelError(null);
    await run("create", async () => {
      const created = await api.post<{ knowledgeBase?: { id?: string } }>("/api/knowledge", {
        action: "create_base",
        name,
        description: description || undefined,
        ...(needsCustomer && customerId ? { teamId: customerId } : {}),
      });
      clearIfUnchanged(setName, name, "");
      clearIfUnchanged(setDescription, description, "");
      const createdId = created?.knowledgeBase?.id;
      if (createdId && createdId !== selectedId) clearBaseContent();
      addToast("success", t("knowledgePage.created"));
      await loadBases(createdId);
    }, { fallback: t("knowledgePage.error"), onError: panelErrorHandler("bases") });
  }

  async function saveBase() {
    if (!baseEdit) return;
    const target = baseEdit;
    setPanelError(null);
    await run(`edit-base-${target.id}`, async () => {
      await api.post(
        "/api/knowledge",
        { action: "update_base", knowledgeBaseId: target.id, name: target.name, description: target.description.trim() || null },
      );
      setBaseEdit(null);
      addToast("success", t("knowledgePage.baseUpdated"));
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: panelErrorHandler("bases") });
  }

  async function toggleBase(base: KnowledgeBase) {
    setPanelError(null);
    const enable = base.isActive === false;
    await run(`toggle-base-${base.id}`, async () => {
      await api.post("/api/knowledge", { action: "update_base", knowledgeBaseId: base.id, isActive: enable });
      addToast("success", t(enable ? "knowledgePage.baseEnabled" : "knowledgePage.baseDisabled"));
      await loadBases();
    }, { fallback: t("knowledgePage.error"), onError: panelErrorHandler("bases") });
  }

  async function removeDoc(documentId: string) {
    if (!canManage) return;
    setDeleteError(null);
    await run(`del-${documentId}`, async () => {
      await api.delete(`/api/knowledge?documentId=${encodeURIComponent(documentId)}`);
      await loadDetail();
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
      await api.delete(`/api/knowledge?id=${encodeURIComponent(target.id)}`);
      setBasePendingDelete(null);
      clearDeletedBase(target);
      await loadBases();
      addToast("success", t("knowledgePage.baseDeleted"));
    }, { fallback: t("knowledgePage.error"), onError: setDeleteError });
  }

  return {
    library, actions, panelErrorHandler, panelNotice, setPanelError, error, setError, busy,
    customerId, setCustomerId, name, setName, description, setDescription, createBase, bases, selectedId, selectBase,
    baseEdit, setBaseEdit, saveBase, toggleBase, openDocument, editorDialog, deleteError, setDeleteError,
    basePendingDelete, setBasePendingDelete, removeBase, documentPendingDelete, setDocumentPendingDelete, removeDoc,
  };
}

function KnowledgeBaseDirectory({ workspace, canManage, customers = [], needsCustomer = false }: KnowledgeClientProps & {
  workspace: ReturnType<typeof useKnowledgeWorkspace>;
}) {
  const { t } = useI18n();
  const {
    baseEdit, panelNotice, customerId, setCustomerId, name, setName, description, setDescription,
    busy, createBase, bases, selectedId, selectBase, setPanelError, setBaseEdit, toggleBase,
    setDeleteError, setBasePendingDelete,
  } = workspace;
  return (
    <SurfacePanel
      title={t("knowledgePage.basesTitle")}
      description={t("knowledgePage.basesDescription")}
    >
      <div className="space-y-3">
        {!baseEdit && panelNotice("bases")}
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
                  onClick={() => selectBase(b.id)}
                  className="min-w-0 flex-1 px-3 py-2 text-left text-xs text-[var(--text-secondary)]"
                >
                  <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                  <span>{baseLabel(b)}</span>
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
                      aria-label={t("knowledgePage.editBaseAria", { name: baseLabel(b) })}
                    disabled={busy !== null}
                    onClick={() => { setPanelError(null); setBaseEdit({ id: b.id, name: b.name, description: b.description ?? "" }); }}>
                    {t("knowledgePage.edit")}
                  </ActionButton>
                )}
                {canManage && (
                  <ActionButton
                    variant={b.isActive === false ? "success" : "warning"}
                      aria-label={t(b.isActive === false ? "knowledgePage.enableBaseAria" : "knowledgePage.disableBaseAria", { name: baseLabel(b) })}
                    disabled={busy !== null}
                    onClick={() => void toggleBase(b)}>
                    {t(b.isActive === false ? "knowledgePage.enable" : "knowledgePage.disable")}
                  </ActionButton>
                )}
                {canManage && (
                  <ActionButton
                    variant="danger"
                      aria-label={t("knowledgePage.deleteBaseAria", { name: baseLabel(b) })}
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
  );
}

export function KnowledgeClient(props: KnowledgeClientProps) {
  const { t } = useI18n();
  const { canManage } = props;
  const workspace = useKnowledgeWorkspace(props);
  const {
    library, actions, panelErrorHandler, panelNotice, setPanelError, error, setError, busy,
    baseEdit, setBaseEdit, saveBase, openDocument, editorDialog, deleteError, setDeleteError,
    basePendingDelete, setBasePendingDelete, removeBase, documentPendingDelete, setDocumentPendingDelete, removeDoc,
  } = workspace;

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
        <KnowledgeBaseDirectory {...props} workspace={workspace} />

        <KnowledgeDocuments
          canManage={canManage}
          library={library}
          actions={actions}
          notice={panelNotice("ingest")}
          onError={panelErrorHandler("ingest")}
          openDocument={openDocument}
          onDelete={(document) => {
            setDeleteError(null);
            setDocumentPendingDelete(document);
          }}
        />
      </div>

      <KnowledgeSearchPanel
        library={library}
        busy={busy}
        notice={panelNotice("search")}
        onSearch={(query) => {
          setPanelError(null);
          return library.search(query, panelErrorHandler("search"));
        }}
      />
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
            {panelNotice("bases")}
            <FormField label={t("knowledgePage.namePlaceholder")} htmlFor="knowledge-base-edit-name">
              <input disabled={busy !== null} id="knowledge-base-edit-name" className={UI_INPUT} maxLength={120} value={baseEdit.name}
                onChange={(e) => setBaseEdit((current) => current ? { ...current, name: e.target.value } : current)} />
            </FormField>
            <FormField label={t("knowledgePage.descPlaceholder")} htmlFor="knowledge-base-edit-description">
              <input disabled={busy !== null} id="knowledge-base-edit-description" className={UI_INPUT} maxLength={500} value={baseEdit.description}
                onChange={(e) => setBaseEdit((current) => current ? { ...current, description: e.target.value } : current)} />
            </FormField>
            <ActionButton type="submit" disabled={!baseEdit.name.trim() || busy !== null}>
              {busy === `edit-base-${baseEdit.id}` ? t("knowledgePage.working") : t("common.saveChanges")}
            </ActionButton>
          </form>
        </Dialog>
      ) : null}
      {editorDialog}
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
          name: basePendingDelete ? baseLabel(basePendingDelete) : "",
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
