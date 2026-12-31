"use client";

import { useCallback, useState } from "react";
import { UNSUCCESSFUL_DEPLOYMENT_STATUSES } from "@/lib/deployment/status";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { EmptyState, PageHeader, SurfacePanel, Toolbar } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { useToast } from "@/components/toast-provider";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useIdempotencyKey } from "@/lib/hooks/use-idempotency-key";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { useI18n } from "@/lib/i18n/use-locale";
import type { Locale } from "@/lib/i18n/translations";

import { TemplateForm } from "./template-form";
import { DeployButton, type LaunchApproval } from "./template-deploy-button";
import { TemplateTagFilter } from "./template-tag-filter";
import type { Template } from "./template-types";
import { getErrorMessage } from "@/lib/http/error-message";
import { entryControlId, NEW_ENTRY_BUTTON, useListEditor } from "@/lib/hooks/use-list-editor";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { Badge, Notice } from "@/components/ui-primitives";
import { RowActions } from "@/components/row-actions-menu";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { Plus } from "@/components/icons";
import { IconFileCode } from "@/components/nav-icons";

/** What `/api/command-templates` answers with: one page of the list and where it stands in the whole. */
type TemplateListPage = { templates?: Template[]; truncated?: boolean; limit?: number; total?: number };

/** The list with the next page added after it; a template already listed (the list moved meanwhile) appears once. */
export function appendTemplatePage(current: Template[], next: Template[]): Template[] {
  const listed = new Set(current.map((template) => template.id));
  return [...current, ...next.filter((template) => !listed.has(template.id))];
}

type Props = {
  templates: Template[];
  canCreate: boolean;
  canDeploy?: boolean;
  /** Without server:read the deploy panel has no target to offer, and says why rather than "no servers". */
  canReadServers?: boolean;
  /** More templates exist than the list holds (listLimit). */
  truncated?: boolean;
  listLimit?: number;
  /** How many templates there are in all; "load more" reads the ones after the list. */
  listTotal?: number;
  canManageSnippets?: boolean;
  canReadDeployments?: boolean;
  locale?: Locale;
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
};

function useTemplateList({
  templates: initialTemplates,
  canCreate,
  canDeploy = false,
  canReadServers = true,
  truncated: initialTruncated = false,
  listLimit: initialListLimit = 200,
  listTotal: initialListTotal,
  canManageSnippets = false,
  canReadDeployments = false,
}: Props) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [templates, setTemplates] = useState(initialTemplates);
  const [listShape, setListShape] = useState({ truncated: initialTruncated, limit: initialListLimit, total: initialListTotal ?? initialTemplates.length });
  const { run: runLoadMore, busyKey: loadingMoreKey } = useAsyncAction();
  const loadingMore = loadingMoreKey !== null;
  const { open: formOpen, editing, panelRef, openNew, openEdit, close: closeForm } = useListEditor<Template>();
  const { state: filters, setField: setFilter } = useUrlQueryState({ tag: "", q: "" });
  const filterTag = filters.tag || null;
  const searchQuery = filters.q || "";
  const setFilterTag = (tag: string | null) => setFilter("tag", tag ?? "");
  const { run: runDeploy, busyKey: deploying } = useAsyncAction();
  const { keyFor, settle } = useIdempotencyKey();
  const [templatePendingDelete, setTemplatePendingDelete] = useState<Template | null>(null);

  const closeDeleteDialog = useCallback(() => setTemplatePendingDelete(null), []);

  const needle = searchQuery.trim().toLowerCase();
  const filtered = templates.filter((item) => {
    if (filterTag && !item.tags.includes(filterTag)) return false;
    if (needle) {
      return (
        item.name.toLowerCase().includes(needle) ||
        (item.description ?? "").toLowerCase().includes(needle) ||
        item.command.toLowerCase().includes(needle)
      );
    }
    return true;
  });

  // Reads the list again; says so when it cannot. It used to throw into whatever had just succeeded.
  const refresh = useCallback(async () => {
    try {
      const data = await api.get<TemplateListPage>("/api/command-templates");
      setTemplates(data.templates ?? []);
      setListShape((current) => ({ truncated: data.truncated === true, limit: data.limit ?? current.limit, total: data.total ?? data.templates?.length ?? 0 }));
    } catch (err) {
      addToast("error", getErrorMessage(err, t("templatesPage.toast.refreshFailed")));
    }
  }, [addToast, t]);

  // The templates after the ones listed, one page at a time: past the first page they could not be reached at all.
  const loadMore = useCallback(() => runLoadMore("more", async () => {
    const data = await api.get<TemplateListPage>(`/api/command-templates?offset=${templates.length}`);
    setTemplates((current) => appendTemplatePage(current, data.templates ?? []));
    setListShape((current) => ({ truncated: data.truncated === true, limit: data.limit ?? current.limit, total: data.total ?? current.total }));
  }, { fallback: t("templatesPage.loadMoreFailed"), onError: (message) => addToast("error", message) }), [addToast, runLoadMore, t, templates.length]);

  // A refusal is said in the dialog that asked, which stays open.
  const handleDelete = useCallback(
    async (id: string) => {
      await api.delete(`/api/command-templates?id=${encodeURIComponent(id)}`);
      // Gone, whatever reading the list again says: with both in one try, an unanswered refresh reported
      // the deletion as failed and left the card in place.
      setTemplatePendingDelete(null);
      setTemplates((current) => current.filter((item) => item.id !== id));
      addToast("success", t("templatesPage.toast.deleted"));
      void refresh();
    },
    [addToast, refresh, t],
  );

  const handleDeploy = useCallback(
    async (template: Template, serverIds: string[], vars: Record<string, string>, approval: LaunchApproval): Promise<boolean | "changed"> => {
      const submitted = await runDeploy(template.id, async () => {
        const request = {
          templateId: template.id,
          serverIds,
          variables: vars,
          ...approval,
          reason: t("templatesPage.deployReason", { name: template.name }),
        };
        let result;
        try {
          result = await api.post<{ deployment?: { id?: string; status?: string; commandRequestId?: string | null } }>("/api/deployments", request, {
            headers: { "Idempotency-Key": keyFor(JSON.stringify(request)) },
          });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          addToast("error", error.message);
          settle();
          return "changed" as const;
        }
        settle();
        if (UNSUCCESSFUL_DEPLOYMENT_STATUSES.has(result.deployment?.status ?? "")) {
          addToast("error", t("templatesPage.toast.submitFailed"));
          return false;
        }
        // Whether it runs or waits for somebody, and the way to it.
        const { id, status, commandRequestId } = result.deployment ?? {};
        const waits = status === "PENDING";
        addToast(waits ? "info" : "success", t(waits ? "templatesPage.toast.waiting" : "templatesPage.toast.started"), {
          duration: 8000,
          action: waits && commandRequestId ? { label: t("templatesPage.toast.viewRequest"), href: commandRequestHref(commandRequestId) }
            : canReadDeployments && id ? { label: t("templatesPage.toast.viewProgress"), href: deploymentRunHref(id) } : undefined,
        });
        return true;
      }, { fallback: t("templatesPage.toast.submitFailed"), onError: (message) => addToast("error", message) });
      return submitted ?? false;
    },
    [addToast, canReadDeployments, keyFor, runDeploy, settle, t],
  );

  return {
    t, addToast, templates, listShape, loadingMore, formOpen, editing, panelRef, openNew, openEdit,
    closeForm, setFilter, filterTag, searchQuery, setFilterTag, deploying, templatePendingDelete,
    setTemplatePendingDelete, closeDeleteDialog, needle, filtered, refresh, loadMore, handleDelete,
    handleDeploy, canCreate, canDeploy, canReadServers, canManageSnippets, canReadDeployments,
  };
}

function TemplateResults({ list }: { list: ReturnType<typeof useTemplateList> }) {
  const {
    t, templates, formOpen, openNew, openEdit, setFilter, filterTag, setFilterTag, deploying,
    setTemplatePendingDelete, needle, filtered, handleDeploy, canCreate, canDeploy, canReadServers,
  } = list;
  return (
    <>
      {filtered.length === 0 && (filterTag || needle) && templates.length > 0 ? (
        // Templates exist and none matches the active tag or search query.
        <EmptyState
          icon={<IconFileCode size={20} />}
          variant="boxed"
          action={
            <ActionButton
              size="sm"
              variant="outline"
              onClick={() => {
                setFilterTag(null);
                setFilter("q", "");
              }}
            >
              {t("templatesPage.filter.clear")}
            </ActionButton>
          }
        >
          {filterTag ? t("templatesPage.emptyForTag", { tag: filterTag }) : t("common.noMatches")}
        </EmptyState>
      ) : filtered.length === 0 ? (
        formOpen ? null : (
          <EmptyState
            icon={<IconFileCode size={20} />}
            variant="boxed"
            title={t("templatesPage.empty")}
            action={canCreate ? (
              <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={openNew}>
                {t("templatesPage.action.create")}
              </ActionButton>
            ) : undefined}
          />
        )
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((tmpl) => (
            <article
              key={tmpl.id}
              data-card
              className="flex min-w-0 flex-col p-4 transition-colors duration-150 hover:bg-[var(--surface-elevated)] has-[[data-template-deploy]]:col-span-full"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="ui-title-group">
                    {tmpl.name}
                  </h3>
                  {tmpl.description && (
                    <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                      {tmpl.description}
                    </p>
                  )}
                </div>
                {tmpl.isBuiltin && (
                  <Badge tone="accent" className="shrink-0">
                    {t("templatesPage.badge.builtin")}
                  </Badge>
                )}
              </div>
              {/* Clamp an inner block: clamping the padded box itself leaves a sliced
                  third line visible inside the bottom padding. Another author's command
                  withheld from this reader says so, instead of an empty box. */}
              {tmpl.bodyHidden ? (
                <div data-inset className="mt-2.5 px-3 py-2 text-xs text-[var(--text-muted)]" data-testid="template-body-hidden">
                  {t("templatesPage.bodyHidden")}
                </div>
              ) : (
                <div data-inset className="mt-2.5 px-3 py-2 font-mono text-xs text-[var(--text-secondary)]" title={tmpl.command}>
                  <span className="line-clamp-2 break-all">{tmpl.command}</span>
                </div>
              )}
              {tmpl.rollbackCommand && (
                <div
                  className="ui-mono mt-2 rounded-md bg-[var(--surface-elevated)] px-3 py-2 text-xs text-[var(--text-secondary)]"
                  title={tmpl.rollbackCommand}
                >
                  <span className="line-clamp-2 break-all">
                    <span className="mr-2 font-sans text-xs text-[var(--success)]">
                      {t("templatesPage.badge.rollback")}
                    </span>
                    {tmpl.rollbackCommand}
                  </span>
                </div>
              )}
              {tmpl.variables.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {tmpl.variables.map((v) => (
                    <Badge key={v} tone="neutral" className="font-mono">
                      {`{{${v}}}`}
                    </Badge>
                  ))}
                </div>
              )}
              {tmpl.tags.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {tmpl.tags.map((tag) => (
                    <Badge key={tag}>
                      #{tag}
                    </Badge>
                  ))}
                </div>
              )}
              {/* At the card's foot, so the buttons of a row of cards line up whatever the command's length. */}
              <div className="mt-auto pt-3">
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2">
                  {canDeploy && !tmpl.bodyHidden && (
                    <DeployButton
                      template={tmpl}
                      canReadServers={canReadServers}
                      onDeploy={handleDeploy}
                      loading={deploying === tmpl.id}
                    />
                  )}
                  {/* Offered only where the server accepts it: another author's template is not this reader's to change. */}
                  {canCreate && !tmpl.isBuiltin && tmpl.canEdit !== false ? (
                    <RowActions
                      name={tmpl.name}
                      className="ml-auto"
                      menuTriggerId={entryControlId(tmpl.id)}
                      items={[
                        { label: t("templatesPage.edit.action"), onSelect: () => openEdit(tmpl), disabled: formOpen, note: formOpen ? t("templatesPage.edit.busy") : undefined },
                        { label: t("templatesPage.delete.action"), onSelect: () => setTemplatePendingDelete(tmpl), danger: true },
                      ]}
                    />
                  ) : null}
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}

export function TemplateListClient(props: Props) {
  const { header } = props;
  const list = useTemplateList(props);
  const {
    t, addToast, templates, listShape, loadingMore, formOpen, editing, panelRef, openNew, closeForm,
    setFilter, filterTag, searchQuery, setFilterTag, templatePendingDelete, closeDeleteDialog,
    refresh, loadMore, handleDelete, canCreate, canManageSnippets, canReadDeployments,
  } = list;

  return (
    <div className="space-y-6">
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
          {canManageSnippets ? (
            <ButtonLink href="/snippets" size="sm" variant="secondary">
              {t("templatesPage.openSnippets")}
            </ButtonLink>
          ) : null}
          {canCreate && !formOpen ? (
            <ActionButton id={NEW_ENTRY_BUTTON} icon={<Plus size={16} aria-hidden />} type="button" onClick={openNew}>
              {t("templatesPage.action.create")}
            </ActionButton>
          ) : null}
        </PageHeader>
      ) : null}
      <PageGuide
        title={t("templatesPage.guide.title")}
        summary={t("templatesPage.guide.summary")}
        steps={[
          t("templatesPage.guide.step1"),
          t("templatesPage.guide.step2"),
          t("templatesPage.guide.step3"),
        ]}
        links={[
          ...(canReadDeployments ? [{ label: t("templatesPage.toast.viewDeployments"), href: "/deployments" }] : []),
          ...(canManageSnippets ? [{ label: t("templatesPage.openSnippets"), href: "/snippets" }] : []),
        ]}
      />
      <ConfirmDialog
        open={templatePendingDelete !== null}
        title={t("templatesPage.delete.title")}
        description={t("templatesPage.delete.confirm", { name: templatePendingDelete?.name ?? "" })}
        cancelLabel={t("templatesPage.delete.cancel")}
        confirmLabel={t("templatesPage.delete.confirm2")}
        errorFallback={t("templatesPage.toast.deleteFailed")}
        onCancel={closeDeleteDialog}
        onConfirm={() => templatePendingDelete && handleDelete(templatePendingDelete.id)}
        closeOnBackdrop={false}
      />

      {listShape.truncated ? (
        // How many are shown of how many, and the way to the rest: search and tags only see what is listed.
        <Notice
          tone="warning"
          compact
          data-testid="templates-truncated"
          action={{ label: t("templatesPage.loadMore"), onClick: () => void loadMore(), disabled: loadingMore }}
        >
          {t("templatesPage.truncated", { shown: templates.length, total: Math.max(listShape.total, templates.length) })}
        </Notice>
      ) : null}

      {templates.length > 0 && (
        <Toolbar className="flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <label htmlFor="templates-search" className="sr-only">{t("common.search")}</label>
          <input
            id="templates-search"
            type="search"
            value={searchQuery}
            onChange={(e) => setFilter("q", e.target.value)}
            placeholder={t("templatesPage.searchPlaceholder")}
            className={cn(UI_INPUT, "w-full sm:w-64")}
          />
          <TemplateTagFilter templates={templates} selected={filterTag} onSelect={setFilterTag} />
        </Toolbar>
      )}

      {formOpen && (
        <div ref={panelRef} className="mb-1 scroll-mt-24">
          <SurfacePanel title={editing ? t("templatesPage.edit.title", { name: editing.name }) : t("templatesPage.action.create")}>
            {/* Keyed by what is edited: opening another template starts from its own values. */}
            <TemplateForm
              key={editing?.id ?? "new"}
              template={editing ?? undefined}
              onClose={(saved) => {
                closeForm();
                if (!saved) return;
                addToast("success", editing ? t("templatesPage.toast.updated", { name: editing.name }) : t("templatesPage.toast.created"));
                void refresh();
              }}
            />
          </SurfacePanel>
        </div>
      )}

      <TemplateResults list={list} />
      {listShape.truncated ? (
        <div className="flex justify-center">
          <ActionButton variant="secondary" loading={loadingMore} onClick={() => void loadMore()} data-testid="templates-load-more">
            {t("templatesPage.loadMore")}
          </ActionButton>
        </div>
      ) : null}
    </div>
  );
}
