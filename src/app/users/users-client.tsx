"use client";

import { useState, useEffect, useEffectEvent, useCallback, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useTeamDirectory } from "@/lib/hooks/use-team-directory";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { api } from "@/lib/http/api-client";
import { pageCount } from "@/lib/http/pagination";
import { EmptyState, ListPanel, PageHeader, Toolbar } from "@/components/page-shell";
import { Pagination } from "@/components/pagination";
import { SkeletonList } from "@/components/skeleton";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import {
  UsersCreateForm,
  statusLabel,
  type CreateUserFormState,
  type PasswordRules,
} from "./users-forms";
import type { IdentityTemplateInfo } from "@/components/users/template-permissions";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Plus, Search } from "@/components/icons";
import { Notice } from "@/components/ui-primitives";
import { replaceBrowserUrl } from "@/lib/browser-history";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { isImeComposition } from "@/lib/ui/keyboard";
import { useUserAccountActions, type UserInfo } from "./use-user-account-actions";
import { UserDirectoryRow } from "./user-directory-row";
import { DEFAULT_IDENTITY_TEMPLATE_ID } from "@/lib/auth/identity-templates";

/** The directory's status filter; "" is every state. */
const STATUS_FILTERS = ["", "ACTIVE", "DISABLED", "PENDING_PASSWORD_RESET"] as const;

function newAccount(teamId: string | null): CreateUserFormState {
  return { username: "", displayName: "", password: "", accountType: "customer", teamId: teamId ?? "", identityTemplateId: DEFAULT_IDENTITY_TEMPLATE_ID };
}

const NO_USERS: UserInfo[] = [];
/** Fixed page size for the users list (matches the API request below). */
const USER_PAGE_SIZE = 50;
/** The search box asks the server after a pause in typing, as the audit log does; Enter asks at once. */
const SEARCH_DEBOUNCE_MS = 300;

function sameCreateForm(a: CreateUserFormState, b: CreateUserFormState): boolean {
  return a.username === b.username && a.displayName === b.displayName && a.password === b.password
    && a.accountType === b.accountType && a.teamId === b.teamId && a.identityTemplateId === b.identityTemplateId;
}

/** The address without the deep link's own parameters, so that a reload or Back does not open the form again. */
function withoutCreateLink(href: string): string {
  const url = new URL(href);
  url.searchParams.delete("create");
  url.searchParams.delete("teamId");
  return `${url.pathname}${url.search}${url.hash}`;
}

type ManagementProps = {
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  canManage?: boolean;
  currentUserId?: string;
  currentTeamId?: string | null;
  /** The password policy in force, so that the fields can say what a password has to have. */
  passwordRules?: PasswordRules;
};

function useUserManagement({ currentTeamId = null, canManage = false, passwordRules }: ManagementProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { state: urlState, setField: setUrlField, patch: patchUrl } = useUrlQueryState({ page: "1", q: "", status: "", customer: "" });
  const page = Math.max(1, Number.parseInt(urlState.page || "1", 10) || 1);
  // Narrow the directory to one state, one customer, the platform administrators or the accounts without a customer.
  const statusFilter = (STATUS_FILTERS as readonly string[]).includes(urlState.status || "") ? urlState.status || "" : "";
  const customerFilter = urlState.customer || "";
  const filtered = Boolean(statusFilter || customerFilter);
  const setPage = (value: number) => setUrlField("page", String(Math.max(1, value)));
  // The box stays controlled; the query the list reads lags behind it while typing.
  const searchQuery = urlState.q || "";
  const setSearchQuery = (value: string) => patchUrl({ q: value, page: "1" });
  const [debouncedSearch, setDebouncedSearch] = useState(searchQuery);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchQuery), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);
  const search = debouncedSearch.trim();
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createForm, setCreateForm] = useState(() => newAccount(currentTeamId));
  const [createBaseline, setCreateBaseline] = useState(createForm);
  const { run: runCreate, busyKey: creatingKey } = useAsyncAction();
  const creating = creatingKey !== null;
  // The directory has shown an account: from then on the search box stays, also while a search reloads the list.
  const [seenAccounts, setSeenAccounts] = useState(false);

  // Only the newest page lands: an older one answering late (rapid paging) is dropped.
  const userList = useApiResource<{ users: UserInfo[]; total: number }>({
    key: JSON.stringify([page, search, statusFilter, customerFilter]),
    fetcher: async (signal) => {
      const query = (search ? `&q=${encodeURIComponent(search)}` : "")
        + (statusFilter ? `&status=${encodeURIComponent(statusFilter)}` : "")
        + (customerFilter ? `&customer=${encodeURIComponent(customerFilter)}` : "");
      const data = await api.get<{ users?: UserInfo[]; total?: number } | UserInfo[]>(`/api/users?page=${page}&pageSize=${USER_PAGE_SIZE}${query}`, { signal });
      const list = Array.isArray(data) ? data : data.users ?? [];
      return { users: list, total: Array.isArray(data) ? data.length : data.total ?? list.length };
    },
    onSuccess: ({ users: list, total }) => {
      if (list.length > 0) setSeenAccounts(true);
      // A saved link or a status change can leave the current page past the end.
      const lastPage = Number(pageCount(total, USER_PAGE_SIZE));
      if (list.length === 0 && page > lastPage) setPage(lastPage);
    },
    onError: (err) => addToast("error", getErrorMessage(err, t("usersPage.error.loadFailed"))),
  });
  const { loading, reload: fetchUsers } = userList;
  const loadFailed = userList.error !== null;
  const users = (!loadFailed && userList.data?.users) || NO_USERS;
  const total = userList.data?.total ?? 0;

  const directory = useTeamDirectory(canManage);
  const identities = useApiResource({
    key: canManage ? "/api/identity-templates" : null,
    fetcher: (signal) => api.get<{ templates: IdentityTemplateInfo[] }>("/api/identity-templates", { signal }),
    errorFallback: t("usersPage.error.optionsFailed"),
  });
  const customers = directory.data?.teams ?? [];
  const templates = identities.data?.templates ?? [];
  const optionsError = directory.error
    ? getErrorMessage(directory.error, t("usersPage.error.optionsFailed"))
    : identities.error;
  const optionsLoaded = Boolean(optionsError || (directory.data && identities.data));

  // A link that asks for the form (`/users?create=1&teamId=…`: the next step after a new customer, the command
  // palette) opens it, also on a page already open. Only a live option can be submitted.
  const searchParams = useSearchParams();
  const wantsCreate = searchParams?.get("create") === "1";
  const linkedTeamId = searchParams?.get("teamId") ?? null;
  const openLinkedAccount = useEffectEvent((teamId: string | null) => {
    setShowCreateForm(true);
    if (!sameCreateForm(createForm, createBaseline)) return;
    const linked = newAccount(teamId);
    setCreateForm(linked);
    setCreateBaseline(linked);
  });
  useEffect(() => {
    if (!wantsCreate) return;
    replaceBrowserUrl(withoutCreateLink(window.location.href));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address asked for the form
    if (canManage) openLinkedAccount(linkedTeamId ?? currentTeamId);
  }, [wantsCreate, linkedTeamId, canManage, currentTeamId]);

  // The form stays editable while a create is in flight; its success must
  // not wipe another user typed meanwhile.
  const latestCreateForm = useRef(createForm);
  useEffect(() => {
    latestCreateForm.current = createForm;
  }, [createForm]);

  const createDirty = showCreateForm && !sameCreateForm(createForm, createBaseline);
  const closeCreateForm = useCallback(() => {
    const fresh = newAccount(currentTeamId);
    setShowCreateForm(false);
    setCreateForm(fresh);
    setCreateBaseline(fresh);
  }, [currentTeamId, setShowCreateForm, setCreateForm, setCreateBaseline]);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty: createDirty, onDiscard: closeCreateForm });

  // Something to search once the directory has shown an account, and for as long as a search is typed.
  const showSearch = seenAccounts || searchQuery !== "" || filtered;

  const { rowActions, dialogs, setOneTimePassword } = useUserAccountActions(fetchUsers, passwordRules);

  const handleCreate = async (assignment: string) => {
    const submitted = createForm;
    await runCreate("create", async () => {
      const { accountType, teamId, identityTemplateId, ...identity } = createForm;
      await api.post("/api/users", {
        ...identity,
        account: accountType === "admin" ? { type: "admin" } : { type: "customer", teamId, identityTemplateId },
      });
      addToast("success", t("usersPage.success.created", { name: submitted.username, assignment }));
      setOneTimePassword({ username: submitted.username, password: submitted.password, assignment });
      if (latestCreateForm.current === submitted) closeCreateForm();
      void fetchUsers();
    }, { fallback: t("usersPage.error.createFailed"), onError: (message) => addToast("error", message) });
  };

  return {
    t, patchUrl, page, statusFilter, customerFilter, filtered, setPage, searchQuery, setSearchQuery,
    debouncedSearch, setDebouncedSearch, search, showCreateForm, setShowCreateForm, createForm,
    setCreateForm, creating, loading, fetchUsers, loadFailed, users, total, customers, templates,
    optionsError, optionsLoaded, requestDiscard, discardDialog, showSearch, rowActions, dialogs,
    handleCreate, canManage, passwordRules,
  };
}

export function UserManagementClient(props: ManagementProps) {
  const { header, currentUserId = "" } = props;
  const {
    t, patchUrl, page, statusFilter, customerFilter, filtered, setPage, searchQuery, setSearchQuery,
    debouncedSearch, setDebouncedSearch, search, showCreateForm, setShowCreateForm, createForm,
    setCreateForm, creating, loading, fetchUsers, loadFailed, users, total, customers, templates,
    optionsError, optionsLoaded, requestDiscard, discardDialog, showSearch, rowActions, dialogs,
    handleCreate, canManage, passwordRules,
  } = useUserManagement(props);

  return (
    <div>
      {(() => {
        // The command opens the form under the header and steps aside while it is open; the form's own Cancel
        // closes it, asking first when something was typed (this button used to discard it in silence).
        const createAction = canManage && !showCreateForm ? (
          <ActionButton variant="primary" icon={<Plus size={16} aria-hidden />} onClick={() => setShowCreateForm(true)}>
            {t("usersPage.action.create")}
          </ActionButton>
        ) : null;
        if (header) return <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description}>{createAction}</PageHeader>;
        return createAction ? <Toolbar className="justify-end">{createAction}</Toolbar> : null;
      })()}
      {showCreateForm && (
        <UsersCreateForm
          t={t}
          createForm={createForm}
          setCreateForm={setCreateForm}
          creating={creating}
          onSubmit={handleCreate}
          customers={customers}
          templates={templates}
          optionsError={optionsError}
          optionsLoaded={optionsLoaded}
          passwordRules={passwordRules}
          onCancel={requestDiscard}
        />
      )}
      {discardDialog}

      <ListPanel
        title={t("usersPage.title2")}
        description={canManage ? t("usersPage.directoryScope") : undefined}
        count={loading ? "…" : total || users.length}
        actions={showSearch ? (
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <select
              value={statusFilter}
              aria-label={t("usersPage.filter.status")}
              onChange={(event) => patchUrl({ status: event.target.value, page: "1" })}
              className={cn(UI_INPUT, "w-auto")}
            >
              <option value="">{t("usersPage.filter.allStatuses")}</option>
              {STATUS_FILTERS.filter(Boolean).map((status) => <option key={status} value={status}>{statusLabel(status, t)}</option>)}
            </select>
            {/* Only an administrator sees more than one customer's accounts; a customer account's colleagues are all its own. */}
            {canManage ? (
              <select
                value={customerFilter}
                aria-label={t("usersPage.filter.customer")}
                onChange={(event) => patchUrl({ customer: event.target.value, page: "1" })}
                className={cn(UI_INPUT, "w-auto max-w-[14rem]")}
              >
                <option value="">{t("usersPage.filter.allAccounts")}</option>
                <option value="admins">{t("usersPage.filter.admins")}</option>
                <option value="none">{t("usersPage.noCustomer")}</option>
                {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
                {/* A customer from the address that the list above does not hold (archived, not loaded yet): shown, not lost. */}
                {customerFilter && customerFilter !== "admins" && customerFilter !== "none" && !customers.some((customer) => customer.id === customerFilter)
                  ? <option value={customerFilter}>{customerFilter}</option> : null}
              </select>
            ) : null}
            <div className="relative w-full sm:w-64">
              <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="search"
                value={searchQuery}
                maxLength={100}
                aria-label={t("usersPage.search.label")}
                placeholder={t("usersPage.search.placeholder")}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Enter asks at once; the Enter that confirms an input method's candidate is part of the typing.
                  if (event.key !== "Enter" || isImeComposition(event)) return;
                  event.preventDefault();
                  if (debouncedSearch !== searchQuery) setDebouncedSearch(searchQuery);
                  else void fetchUsers();
                }}
                className={cn(UI_INPUT, "pl-9")}
              />
            </div>
          </div>
        ) : undefined}
        empty={
          loading ? (
            <div className="space-y-3 p-4" aria-busy="true" aria-live="polite">
              <span className="sr-only">{t("usersPage.loading")}</span>
              <SkeletonList count={4} />
            </div>
          ) : loadFailed ? (
            <div className="p-4">
              <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void fetchUsers() }}>
                {t("usersPage.loadFailedHint")}
              </Notice>
            </div>
          ) : users.length === 0 ? (
            search ? (
              <EmptyState
                title={t("common.noMatches")}
                text={t("usersPage.search.noMatches", { query: search })}
                action={<ActionButton size="sm" variant="secondary" onClick={() => { setSearchQuery(""); setDebouncedSearch(""); }}>{t("common.clearSearch")}</ActionButton>}
              />
            ) : filtered ? (
              <EmptyState
                title={t("common.noMatches")}
                text={t("usersPage.filter.noMatches")}
                action={<ActionButton size="sm" variant="secondary" onClick={() => patchUrl({ status: "", customer: "", page: "1" })}>{t("common.clearFilters")}</ActionButton>}
              />
            ) : (
              <EmptyState
                title={t("usersPage.emptyTitle")}
                text={canManage ? t("usersPage.emptyHint") : undefined}
                action={canManage && !showCreateForm ? (
                  <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={() => setShowCreateForm(true)}>
                    {t("usersPage.action.create")}
                  </ActionButton>
                ) : undefined}
              />
            )
          ) : undefined
        }
      >
        {!loading && !loadFailed && users.map((user) => (
          <UserDirectoryRow
            key={user.id}
            user={user}
            canManage={canManage}
            currentUserId={currentUserId}
            actions={rowActions}
          />
        ))}

        {!loading && !loadFailed && (
          <div className="border-t border-[var(--border-subtle)] px-4 py-2 sm:px-5">
            <Pagination page={page} pageSize={USER_PAGE_SIZE} totalItems={total} loading={loading} onPageChange={setPage} />
          </div>
        )}
      </ListPanel>
      {dialogs}
    </div>
  );
}
