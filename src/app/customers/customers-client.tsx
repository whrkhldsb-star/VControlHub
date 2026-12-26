"use client";

import { Pagination } from "@/components/pagination";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { RowActions } from "@/components/row-actions-menu";
import { Plus } from "@/components/icons";
import { EmptyState, ListPanel, ListRow, PageHeader, SurfacePanel } from "@/components/page-shell";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Badge, FormField, FormGrid, Notice } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useSessionGate } from "@/lib/auth/session-context";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import {
  beginScopeSwitchRelease,
  endScopeSwitchRelease,
  finishScopeSwitchRelease,
  formatActiveWorkSummary,
  getActiveWorkSnapshot,
  subscribeActiveWork,
} from "@/lib/forms/active-work-guard";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { announceCustomerScope } from "@/lib/hooks/customer-scope";
import { notifyCustomersChanged, type CustomerChange } from "@/lib/team/customers-changed";
import { getErrorMessage } from "@/lib/http/error-message";
import { formatDate } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { userCreateHref } from "@/lib/ui/deep-links";
import { useToast } from "@/components/toast-provider";
import { CustomerMembersDialog } from "./customer-members-dialog";
import { IdentityTemplatesSection } from "./identity-templates-section";

export type Customer = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  createdAt: string;
  deletedAt: string | null;
  _count: { members: number; servers: number; storageNodes: number };
};

type CustomerFields = { name: string; slug: string; description: string };

const EMPTY_FIELDS: CustomerFields = { name: "", slug: "", description: "" };
const CUSTOMER_FORM_ID = "customer-form";
const DELETE_FORM_ID = "customer-delete-form";

/** The form under the header: a new customer, or one being edited (opened filled in with what it holds). */
type FormState = { mode: "create" } | { mode: "edit"; customer: Customer };

function fieldsOf(customer: Customer): CustomerFields {
  return { name: customer.name, slug: customer.slug, description: customer.description ?? "" };
}

function sameFields(a: CustomerFields, b: CustomerFields): boolean {
  return a.name === b.name && a.slug === b.slug && a.description === b.description;
}

/** What an edit changes and nothing else: re-sent fields would be checked for a change nobody made. */
function changedFields(before: CustomerFields, after: CustomerFields): { name?: string; description?: string | null } {
  const changes: { name?: string; description?: string | null } = {};
  if (after.name.trim() !== before.name.trim()) changes.name = after.name.trim();
  if (after.description.trim() !== before.description.trim()) changes.description = after.description.trim() || null;
  return changes;
}

function useCustomerChanges(afterChange: (change?: CustomerChange, created?: boolean) => Promise<void>) {
  const { t } = useI18n();
  const router = useRouter();
  const { addToast } = useToast();
  const { currentTeamId } = useSessionGate();
  const formAction = useAsyncAction();
  const saving = formAction.busyKey !== null;
  const [form, setForm] = useState<FormState | null>(null);
  const [fields, setFields] = useState<CustomerFields>(EMPTY_FIELDS);
  // Why the last create or edit was refused; said in the form that asked.
  const [formError, setFormError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Customer | null>(null);
  const [deleteConfirmName, setDeleteConfirmName] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The customer just created: its next step is an account to sign in with, made on the users page.
  const [justCreated, setJustCreated] = useState<{ name: string; teamId: string | null } | null>(null);
  // What a reload of the workspace would end: deleting the customer being worked in switches out of it.
  const activeWork = useSyncExternalStore(subscribeActiveWork, getActiveWorkSnapshot, getActiveWorkSnapshot);

  const baseline = form?.mode === "edit" ? fieldsOf(form.customer) : EMPTY_FIELDS;
  const formDirty = form !== null && !sameFields(fields, baseline);
  const closeForm = useCallback(() => {
    setForm(null);
    setFields(EMPTY_FIELDS);
    setFormError(null);
  }, []);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty: formDirty, onDiscard: closeForm });

  function openCreate() {
    setForm({ mode: "create" });
    setFields(EMPTY_FIELDS);
    setFormError(null);
  }

  function openEdit(customer: Customer) {
    setForm({ mode: "edit", customer });
    setFields(fieldsOf(customer));
    setFormError(null);
  }

  async function createCustomer() {
    const name = fields.name.trim();
    setFormError(null);
    await formAction.run("create", async () => {
      const data = await api.post<{ team: { id: string; name: string } }>(
        "/api/teams",
        { name: fields.name, slug: fields.slug.trim() || undefined, description: fields.description || null },
      );
      addToast("success", t("customersPage.created", { name }));
      setJustCreated({ name, teamId: data?.team?.id ?? null });
      closeForm();
      await afterChange(data?.team, true);
    }, { fallback: t("customersPage.error.create"), onError: setFormError });
  }

  async function updateCustomer(customer: Customer) {
    const changes = changedFields(fieldsOf(customer), fields);
    // Nothing changed: the form closes without asking the server anything.
    if (Object.keys(changes).length === 0) {
      closeForm();
      return;
    }
    setFormError(null);
    await formAction.run("update", async () => {
      const data = await api.patch<{ team: { id: string; name: string } }>(`/api/teams/${encodeURIComponent(customer.id)}`, changes);
      addToast("success", t("customersPage.updated", { name: changes.name ?? customer.name }));
      closeForm();
      await afterChange(data?.team);
    }, { fallback: t("customersPage.error.update"), onError: setFormError });
  }

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || saving || !fields.name.trim()) return;
    if (form.mode === "edit") void updateCustomer(form.customer);
    else void createCustomer();
  }

  function openDelete(customer: Customer) {
    setDeleting(customer);
    setDeleteConfirmName("");
    setDeleteError(null);
  }

  function closeDelete() {
    if (busy) return;
    setDeleting(null);
    setDeleteError(null);
  }

  async function deleteCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deleting || busy || deleteConfirmName.trim() !== deleting.name) return;
    // The customer being worked in: the server switches the session out of it and the workspace reloads. Its
    // guards step aside for that reload, as they do for a switch confirmed in the customer menu.
    const leavesScope = deleting.id === currentTeamId;
    setBusy(true);
    setDeleteError(null);
    if (leavesScope) beginScopeSwitchRelease();
    try {
      await api.delete(`/api/teams/${encodeURIComponent(deleting.id)}`);
      addToast("success", t("customersPage.deleted", { name: deleting.name }));
      setDeleting(null);
      const refreshed = afterChange({ id: deleting.id, name: null });
      if (leavesScope) {
        finishScopeSwitchRelease();
        announceCustomerScope(null, null);
        router.refresh();
      }
      await refreshed;
    } catch (error) {
      if (leavesScope) endScopeSwitchRelease();
      // Said in the dialog that asked, which stays open.
      setDeleteError(getErrorMessage(error, t("customersPage.error.delete")));
    } finally {
      setBusy(false);
    }
  }

  async function restoreCustomer(customer: Customer) {
    setBusy(true);
    try {
      await api.post(`/api/teams/${encodeURIComponent(customer.id)}/restore`);
      addToast("success", t("customersPage.restored", { name: customer.name }));
      await afterChange({ id: customer.id, name: customer.name });
    } catch (error) {
      addToast("error", getErrorMessage(error, t("customersPage.error.restore")));
    } finally {
      setBusy(false);
    }
  }

  const editing = form?.mode === "edit" ? form.customer : null;
  const deletingCurrent = deleting !== null && deleting.id === currentTeamId;

  return {
    editor: {
      form, editing, fields, setFields, formError, saving, openCreate, openEdit, submitForm,
      requestDiscard, discardDialog, justCreated, setJustCreated,
    },
    deletion: {
      deleting, deletingCurrent, deleteConfirmName, setDeleteConfirmName, deleteError, setDeleteError,
      activeWork, busy, openDelete, closeDelete, deleteCustomer, restoreCustomer,
    },
  };
}

function CustomerDeleteDialog({ deletion }: { deletion: ReturnType<typeof useCustomerChanges>["deletion"] }) {
  const { t } = useI18n();
  const {
    deleting, deletingCurrent, deleteConfirmName, setDeleteConfirmName, deleteError, setDeleteError,
    activeWork, busy, closeDelete, deleteCustomer,
  } = deletion;
  if (!deleting) return null;
  return (
    <Dialog
      open
      onClose={closeDelete}
      busy={busy}
      title={t("customersPage.deleteTitle", { name: deleting.name })}
      closeLabel={t("common.close")}
      footer={<>
        <ActionButton type="button" variant="secondary" onClick={closeDelete} disabled={busy}>{t("common.cancel")}</ActionButton>
        <ActionButton type="submit" form={DELETE_FORM_ID} variant="danger-solid" loading={busy} disabled={deleteConfirmName.trim() !== deleting.name}>
          {t("customersPage.action.delete")}
        </ActionButton>
      </>}
    >
      <form id={DELETE_FORM_ID} onSubmit={deleteCustomer} className="space-y-3 text-sm text-[var(--text-secondary)]">
        <p>{t("customersPage.deleteImpact", { members: deleting._count.members, servers: deleting._count.servers, storage: deleting._count.storageNodes })}</p>
        <p>{t("customersPage.deleteRestorable")}</p>
        {deletingCurrent && activeWork.hasAny ? (
          <Notice tone="warning" title={t("customersPage.deleteCurrent.title")}>
            {t("customersPage.deleteCurrent.activeWork", { items: formatActiveWorkSummary(activeWork, t) })}
          </Notice>
        ) : null}
        <FormField label={<span className="whitespace-pre-wrap break-words">{t("customersPage.deleteTypeName", { name: deleting.name })}</span>} htmlFor="customer-delete-confirm">
          <input id="customer-delete-confirm" value={deleteConfirmName} onChange={(e) => { setDeleteConfirmName(e.target.value); setDeleteError(null); }} className={UI_INPUT} autoComplete="off" disabled={busy} />
        </FormField>
        {deleteError ? <Notice tone="danger" compact>{deleteError}</Notice> : null}
      </form>
    </Dialog>
  );
}

type CustomerPages = {
  teams: Customer[];
  deletedTeams: Customer[];
  pageSize: number;
  page: number;
  deletedPage: number;
  total: number;
  deletedTotal: number;
};

function useCustomerPages() {
  const { t } = useI18n();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [deletedPage, setDeletedPage] = useState(1);
  const query = new URLSearchParams({ view: "management", page: String(page), deletedPage: String(deletedPage) });
  if (search.trim()) query.set("q", search.trim());
  const url = "/api/teams?" + query;
  const directory = useApiResource({
    key: url,
    fetcher: (signal) => api.get<CustomerPages>(url, { signal }),
    debounceMs: search.trim() && page === 1 && deletedPage === 1 ? 250 : 0,
    keepPreviousData: true,
    errorFallback: t("customersPage.error.load"),
  });

  function find(value: string) {
    setSearch(value);
    setPage(1);
    setDeletedPage(1);
  }

  async function afterChange(change?: CustomerChange, created = false) {
    // A save can finish after leaving the page or switching accounts. Only the originating workspace may apply it.
    if (!mounted.current) return notifyCustomersChanged();
    notifyCustomersChanged(change);
    if (created) find("");
    else if (change?.name === null) setDeletedPage(1);
    else setPage(1);
    await directory.reload();
  }

  return { directory, search, find, setPage, setDeletedPage, afterChange };
}

export function CustomersClient() {
  const { t, locale } = useI18n();
  const { can } = useGateRoute();
  const canManageUsers = can("user:manage");
  const { directory, search, find, setPage, setDeletedPage, afterChange } = useCustomerPages();
  const { data, error: loadError, reload: load, loading } = directory;
  const [membershipRevision, setMembershipRevision] = useState(0);
  const [membersOf, setMembersOf] = useState<Customer | null>(null);

  const {
    editor: {
      form, editing, fields, setFields, formError, saving, openCreate, openEdit, submitForm,
      requestDiscard, discardDialog, justCreated, setJustCreated,
    },
    deletion,
  } = useCustomerChanges(afterChange);
  const { busy, openDelete, restoreCustomer } = deletion;

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={t("customersPage.eyebrow")} title={t("customersPage.title")} description={t("customersPage.description")}>
        {/* The command opens the form below and waits while it is open; the form has its own Cancel. */}
        {form === null ? (
          <ActionButton variant="primary" icon={<Plus size={16} aria-hidden />} onClick={openCreate}>
            {t("customersPage.create")}
          </ActionButton>
        ) : null}
      </PageHeader>
      <nav aria-label={t("customersPage.title")} className="flex flex-wrap gap-4 text-sm underline">
        <a href="#customer-directory">{t("customersPage.listTitle")}</a><a href="#customer-identity-templates">{t("identityTemplatesPage.title")}</a>
      </nav>

      {form !== null && (
        <SurfacePanel
          title={editing ? t("customersPage.editTitle", { name: editing.name }) : t("customersPage.create")}
          description={editing ? undefined : t("customersPage.createHint")}
        >
          <form id={CUSTOMER_FORM_ID} onSubmit={submitForm} className="grid gap-4">
            {formError ? <Notice tone="danger" compact>{formError}</Notice> : null}
            <FormGrid>
              <FormField label={t("customersPage.field.name")} htmlFor="customer-name">
                <input disabled={saving} id="customer-name" value={fields.name} onChange={(e) => setFields((f) => ({ ...f, name: e.target.value }))} className={UI_INPUT} maxLength={80} required />
              </FormField>
              <FormField
                label={t("customersPage.field.slug")}
                htmlFor="customer-slug"
                hint={editing ? t("customersPage.field.slugLocked") : undefined}
              >
                <input disabled={saving || editing !== null} id="customer-slug" value={fields.slug} onChange={(e) => setFields((f) => ({ ...f, slug: e.target.value }))} placeholder={editing ? undefined : t("customersPage.field.slugPlaceholder")} className={UI_INPUT} maxLength={64} />
              </FormField>
              <FormField label={t("customersPage.field.description")} htmlFor="customer-description" className="md:col-span-2">
                <input disabled={saving} id="customer-description" value={fields.description} onChange={(e) => setFields((f) => ({ ...f, description: e.target.value }))} className={UI_INPUT} maxLength={300} />
              </FormField>
            </FormGrid>
            <div className="flex flex-wrap gap-3">
              <ActionButton type="submit" variant="primary" disabled={saving || !fields.name.trim()} loading={saving}>
                {editing ? t("common.saveChanges") : t("customersPage.create")}
              </ActionButton>
              <ActionButton type="button" variant="secondary" onClick={requestDiscard} disabled={saving}>
                {t("common.cancel")}
              </ActionButton>
            </div>
          </form>
        </SurfacePanel>
      )}
      {discardDialog}

      {justCreated ? (
        <Notice tone="success" onDismiss={() => setJustCreated(null)} dismissLabel={t("common.close")}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>{t("customersPage.nextStep.text", { name: justCreated.name })}</span>
            {canManageUsers ? (
              <ButtonLink href={userCreateHref(justCreated.teamId)} size="sm" variant="secondary">
                {t("customersPage.nextStep.action", { name: justCreated.name })}
              </ButtonLink>
            ) : null}
          </div>
        </Notice>
      ) : null}

      {loadError && <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void load() }}>{loadError}</Notice>}
      <label id="customer-directory" className="ui-label grid scroll-mt-24 gap-1">{t("ux.findCustomers")}
        <input type="search" className={UI_INPUT} maxLength={100} value={search} onChange={e => find(e.target.value)} /></label>

      <ListPanel
        title={t("customersPage.listTitle")}
        count={data?.total ?? "…"}
        empty={data?.total === 0 && !search.trim() ? (
          <EmptyState
            title={t("customersPage.empty")}
            text={t("customersPage.emptyHint")}
            action={form !== null ? undefined : (
              <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={openCreate}>
                {t("customersPage.create")}
              </ActionButton>
            )}
          />
        ) : undefined}
      >
        {data?.total === 0 && search.trim() && !loading && <EmptyState title={t("ux.noMatches")} action={<ActionButton onClick={() => find("")}>{t("common.clear")}</ActionButton>} />}
        {data?.teams.map((customer) => (
          <ListRow key={customer.id} className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="whitespace-pre-wrap break-words font-medium text-[var(--text-primary)]">{customer.name}</span>
                <span className="text-xs text-[var(--text-muted)]">{customer.slug}</span>
              </div>
              {customer.description && <p className="mt-1 text-xs text-[var(--text-secondary)]">{customer.description}</p>}
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                <Badge tone="neutral">{t("customersPage.count.members", { count: customer._count.members })}</Badge>
                <Badge tone="neutral">{t("customersPage.count.servers", { count: customer._count.servers })}</Badge>
                <Badge tone="neutral">{t("customersPage.count.storage", { count: customer._count.storageNodes })}</Badge>
                <span className="text-[var(--text-muted)]">{t("customersPage.createdAt", { date: formatDate(customer.createdAt, locale) })}</span>
              </div>
            </div>
            <RowActions
              name={customer.name}
              primary={{ label: t("customersPage.action.members"), onSelect: () => setMembersOf(customer) }}
              items={[
                // While a form is open, the list's edit waits for it.
                { label: t("common.edit"), onSelect: () => openEdit(customer), disabled: form !== null },
                { label: t("customersPage.action.delete"), onSelect: () => openDelete(customer), danger: true },
              ]}
            />
          </ListRow>
        ))}
        {data && <Pagination page={data.page} pageSize={data.pageSize} totalItems={data.total} loading={loading} onPageChange={setPage} />}
      </ListPanel>

      {data && data.deletedTotal > 0 && (
        <Disclosure title={t("customersPage.deletedTitle")} count={data.deletedTotal} description={t("customersPage.deletedHint")}>
          <ul className="divide-y divide-[var(--border-subtle)]">
            {data.deletedTeams.map((customer) => (
              <li key={customer.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 text-sm">
                  <span className="whitespace-pre-wrap break-words font-medium text-[var(--text-primary)]">{customer.name}</span>
                  <span className="ml-2 text-xs text-[var(--text-muted)]">
                    {t("customersPage.deletedAt", { date: formatDate(customer.deletedAt!, locale) })} · {t("customersPage.count.servers", { count: customer._count.servers })}
                  </span>
                </div>
                <ActionButton size="sm" variant="secondary" onClick={() => restoreCustomer(customer)} disabled={busy}>{t("customersPage.action.restore")}</ActionButton>
              </li>
            ))}
          </ul>
          <Pagination page={data.deletedPage} pageSize={data.pageSize} totalItems={data.deletedTotal} loading={loading} onPageChange={setDeletedPage} />
        </Disclosure>
      )}

      <div id="customer-identity-templates" tabIndex={-1} className="scroll-mt-24"><IdentityTemplatesSection membershipRevision={membershipRevision} /></div>

      {membersOf && <CustomerMembersDialog customer={membersOf} onClose={() => setMembersOf(null)} onChanged={() => {
        setMembershipRevision(value => value + 1);
        void load();
      }} />}

      <CustomerDeleteDialog deletion={deletion} />
    </div>
  );
}
